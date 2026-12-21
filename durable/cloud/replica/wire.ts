// V1 keeps all authority and receipt fields in the original envelope. A
// binary page can supply *only* file bodies. No paths or hashes outside
// this one authenticated request are looked up by the decoder.
import { Buffer } from "node:buffer";
import { deflateSync, inflateSync } from "node:zlib";
import { z } from "zod";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import { hash, sha, type Block } from "./store.ts";

export const binaryPage = "application/vnd.weave.page-v1";
const headerLimit = 1 << 20;
const raw = new TextDecoder("utf8", { fatal: true, ignoreBOM: true });
const control = z.strictObject({ codec: z.enum(["raw", "zlib"]), page: z.record(z.string(), z.unknown()) });
const slice = z.strictObject({ id: hash, length: z.int().min(0).max(blockSize) });
export class BadPage extends Error {}

export function frame(bytes: Uint8Array, maxHeader = headerLimit) {
  if (bytes.byteLength < 4) throw new BadPage();
  const n = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  if (n > maxHeader || n + 4 > bytes.byteLength) throw new BadPage();
  const { codec, page } = control.parse(JSON.parse(raw.decode(bytes.subarray(4, n + 4))));
  let body = bytes.subarray(n + 4);
  if (body.byteLength > blockSize) throw new BadPage();
  if (codec === "zlib") {
    // @types/node lacks the info=true overload. Both workerd and Node
    // return the engine here. bytesWritten rejects a hidden trailing body.
    const { buffer, engine } = inflateSync(body, { maxOutputLength: blockSize, info: true }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    if (engine.bytesWritten !== body.byteLength) throw new BadPage();
    body = buffer;
  }
  return { page, body };
}

function unpack(bytes: Uint8Array) {
  const { page, body: data } = frame(bytes);
  let body = data;
  let total = 0;
  const seen = new Map<string, Uint8Array>();
  function fill(entry: { data?: unknown }) {
    const { id, length } = slice.parse(entry.data);
    if ((total += length) > blockSize) throw new BadPage();
    let file = seen.get(id);
    if (!file) {
      file = body.subarray(0, length);
      if (file.length !== length || sha(file) !== id) throw new BadPage();
      seen.set(id, file);
      body = body.subarray(length);
    } else if (file.length !== length) throw new BadPage();
    entry.data = file;
  }
  // Validate the rest with exactly the same schemas as the JSON path.
  const req = page.request as { kind?: unknown; changes?: unknown; data?: unknown };
  if (req?.kind === "part") {
    fill(req);
  } else if (req?.kind === "stage" || req?.kind === "pack") {
    if (!Array.isArray(req.changes) || req.changes.length > 512) throw new BadPage();
    for (const c of req.changes) if (c?.kind === "put") fill(c);
  }
  if (!seen.size || body.byteLength) throw new BadPage();
  return page;
}

export function transferBody(req: Request, bytes: Uint8Array): unknown {
  try {
    return req.headers.get("Content-Type") === binaryPage ? unpack(bytes) : JSON.parse(raw.decode(bytes));
  } catch {
    throw new BadPage();
  }
}

function compress(bytes: Buffer) {
  const sample = 32 << 10;
  if (
    bytes.length >= 1024 &&
    (bytes.length <= sample ||
      deflateSync(bytes.subarray(0, sample), { level: 1 }).length * 20 <= sample * 19)
  ) {
    const packed = deflateSync(bytes, { level: 1 });
    if (packed.length < bytes.length) return { codec: "zlib", data: packed };
  }
  return { codec: "raw", data: bytes };
}

export function encodeBlocks(blocks: Block[]) {
  const unique = new Map<string, Uint8Array>();
  let size = 0;
  if (!blocks.length || blocks.length > 512) throw Error("Invalid read page");
  const value = blocks.map(({ bytes, ...file }) => {
    if ((size += bytes.length) > blockSize) throw Error("Oversized read");
    const id = sha(bytes);
    unique.set(id, bytes);
    return { ...file, data: { id, length: bytes.length } };
  });
  const { codec, data } = compress(Buffer.concat([...unique.values()]));
  const header = Buffer.from(JSON.stringify({ codec, page: { value } }));
  if (header.length > headerLimit) throw Error("Oversized read metadata");
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(header.length);
  return Buffer.concat([prefix, header, data]);
}

export function transferReply(req: Request, value: unknown, action?: unknown, features?: object) {
  const headers = { "Cache-Control": "private, no-store", "Weave-Transfer": "binary-v1" };
  const kind = (action as { kind?: unknown } | null)?.kind;
  if (kind === "readFiles" || kind === "readPack") {
    const blocks = value as Block[];
    if (req.headers.get("Accept") === binaryPage)
      return new Response(encodeBlocks(blocks), { headers: { ...headers, "Content-Type": binaryPage } });
    value = blocks.map(({ bytes, ...file }) => ({ ...file, data: Buffer.from(bytes).toString("base64") }));
  }
  return Response.json({ value, features }, { headers });
}
