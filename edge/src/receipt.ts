import { Aes256Gcm, CipherSuite, DhkemP256HkdfSha256, HkdfSha256 } from "@hpke/core";

// A fresh HPKE context for every POST. Keep the body opaque all the way to
// signature verification on the Dispatcher.
const suite = new CipherSuite({
  kem: new DhkemP256HkdfSha256(),
  kdf: new HkdfSha256(),
  aead: new Aes256Gcm(),
});
export const utf8 = (value: string) => new TextEncoder().encode(value);
export const decode = (value: string) => Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
export function encode(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192) {
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return btoa(raw);
}

const allowed = [
  "webhook-id",
  "webhook-signature",
  "webhook-timestamp",
  "x-github-delivery",
  "x-hub-signature-256",
];
const limit = 200 * 1024;

export async function read(request: Request) {
  const headers: Record<string, string> = {};
  for (const key of allowed) {
    const value = request.headers.get(key);
    if (value === null) continue;
    if (value.length > 1024) return 431;
    // Headers may already be joined by the HTTP runtime. Refuse a second
    // digest or ID rather than silently accepting the first one.
    if (key === "webhook-signature" ? value.includes(", ") : value.includes(",")) return 400;
    headers[key] = value;
  }
  if (
    !(headers["x-github-delivery"] && headers["x-hub-signature-256"]) &&
    !(headers["webhook-id"] && headers["webhook-signature"] && headers["webhook-timestamp"])
  )
    return 400;
  if (Number(request.headers.get("content-length")) > limit) return 413;
  if (!request.body) return 400;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(limit);
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (length + value.length > limit) {
      void reader.cancel();
      return 413;
    }
    bytes.set(value, length);
    length += value.length;
  }
  if (!length) return 400;
  // A single LF separates the compact JSON header map from the raw bytes.
  const prefix = utf8(JSON.stringify(headers) + "\n");
  if (prefix.length > 8192) return 431;
  const plain = new Uint8Array(prefix.length + length);
  plain.set(prefix);
  plain.set(bytes.subarray(0, length), prefix.length);
  return plain;
}

export const recipient = (key: string) => suite.kem.deserializePublicKey(decode(key).buffer);
export async function seal(
  key: string,
  route: string,
  version: string,
  received: number,
  body: Uint8Array<ArrayBuffer>,
) {
  const id = crypto.randomUUID();
  const aad = utf8([id, route, version, received].join("\n"));
  const { enc, ct } = await suite.seal(
    { recipientPublicKey: await recipient(key), info: utf8("weave-edge-receipt-v1") },
    body,
    aad,
  );
  return { id, route, version, received, enc: encode(enc), ciphertext: encode(ct) };
}
