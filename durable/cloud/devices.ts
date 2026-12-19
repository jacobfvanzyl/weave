// Device keys use the same P-256 JWK and DER signatures as weave-host-client.
// Only a digest of an unclaimed, short-lived pairing code survives hibernation.
import type { Atomic, Sql } from "../native/types.ts";
import { z } from "zod";

const encoder = new TextEncoder();
const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const coordinate = z.string().regex(/^[\w-]{43}$/);
const key = z.strictObject({ kty: z.literal("EC"), crv: z.literal("P-256"), x: coordinate, y: coordinate });
const name = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[^\p{Cc}]+$/u);
const deviceId = z.string().regex(/^d-[\w-]{12}$/);
export const offer = z.strictObject({ name: name.optional() });
export const revoke = z.strictObject({ deviceId });
const pair = z.strictObject({
  method: z.literal("pair"),
  code: z.string().max(70),
  device: z.strictObject({ name, publicKey: key, service: z.literal(false).optional() }),
});
const proof = z.strictObject({
  method: z.literal("device"),
  deviceId,
  signature: z.string().regex(/^[\w-]{8,96}$/),
});

export function base64(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}
export function decode(s: string) {
  const bytes = Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0));
  if (base64(bytes) !== s) throw Error("Noncanonical encoding");
  return bytes;
}
export function random(n = 32) {
  return base64(crypto.getRandomValues(new Uint8Array(n)));
}
export async function digest(text: string) {
  return base64(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text))));
}

function code() {
  let bits = 0,
    value = 0,
    text = "";
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  for (const b of crypto.getRandomValues(new Uint8Array(16))) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += alphabet[(value >> bits) & 31];
    }
  }
  return text + alphabet[(value << (5 - bits)) & 31];
}

// Web Crypto takes r || s. Accept only a minimal DER sequence of two
// nonnegative integers, each no wider than the 32-byte field.
export function signature(text: string) {
  const der = decode(text);
  const raw = new Uint8Array(64);
  const invalid = () => Error("Invalid P-256 signature");
  if (der[0] !== 0x30 || der[1] !== der.length - 2 || der.length > 72) throw invalid();
  let i = 2;
  for (const end of [32, 64]) {
    if (der[i++] !== 2) throw invalid();
    const count = der[i++];
    if (!count || i + count > der.length || der[i] >= 128) throw invalid();
    const pad = der[i] === 0 ? 1 : 0;
    if (pad && (count === 1 || der[i + 1] < 128)) throw invalid();
    if (count - pad > 32) throw invalid();
    raw.set(der.subarray(i + pad, i + count), end - count + pad);
    i += count;
  }
  if (i !== der.length) throw invalid();
  return raw;
}

export type Device = { id: string; name: string };
export type Challenge = { dispatcherId: string; nonce: string; expiresAt: number };

export class Devices {
  readonly id: string;
  private sql: Sql;
  private atomic: Atomic;
  private revocations = 0;

  constructor(sql: Sql, atomic: Atomic) {
    this.sql = sql;
    this.atomic = atomic;
    sql("CREATE TABLE IF NOT EXISTS dispatcher(id TEXT PRIMARY KEY)");
    sql(
      "CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY,name TEXT,jwk TEXT UNIQUE,paired INTEGER,seen INTEGER)",
    );
    sql("CREATE TABLE IF NOT EXISTS offers(hash TEXT PRIMARY KEY,name TEXT,expires INTEGER)");
    sql("CREATE TABLE IF NOT EXISTS download_proofs(nonce TEXT PRIMARY KEY, expires INTEGER)");
    const [record] = sql("SELECT id FROM dispatcher");
    this.id = record ? String(record.id) : "dispatcher-" + random(16);
    if (!record) sql("INSERT INTO dispatcher VALUES(?)", this.id);
  }

  async offer(url: string, name?: string) {
    const value = code();
    const hash = await digest(value);
    const expiresAt = Date.now() + 300_000;
    this.atomic(() => {
      this.expire();
      this.sql(
        "DELETE FROM offers WHERE rowid IN (SELECT rowid FROM offers ORDER BY rowid DESC LIMIT -1 OFFSET 2)",
      );
      this.sql("INSERT INTO offers VALUES(?,?,?)", hash, name ?? null, expiresAt);
    });
    return { code: value, expiresAt, url };
  }

  expire() {
    this.sql("DELETE FROM offers WHERE expires <= ?", Date.now());
  }
  deadline() {
    return Number(this.sql("SELECT MIN(expires) AS next FROM offers")[0].next ?? Infinity);
  }

  challenge(expiresAt: number): Challenge {
    return { dispatcherId: this.id, nonce: random(), expiresAt };
  }

  async pair(input: unknown) {
    const { device, code: value } = pair.parse(input);
    const normalized = value.toUpperCase().replace(/[- ]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
    const hash = await digest(normalized);
    const jwk = device.publicKey;
    decode(jwk.x);
    decode(jwk.y);
    await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    return this.atomic(() => {
      const [live] = this.sql("SELECT name FROM offers WHERE hash=? AND expires>?", hash, Date.now());
      if (!live) throw Error("Pairing refused");
      this.sql("DELETE FROM offers WHERE hash=?", hash);
      const id = "d-" + random(9);
      const name = String(live.name ?? device.name);
      this.sql(
        "INSERT INTO devices VALUES(?,?,?,?,?)",
        id,
        name,
        JSON.stringify(jwk),
        Date.now(),
        Date.now(),
      );
      return { id, name };
    });
  }

  async verify(input: unknown, challenge: Challenge) {
    const auth = proof.parse(input);
    const msg = ["weave-dispatcher-auth/1", this.id, auth.deviceId, challenge.nonce].join(" ");
    return this.verifyDevice(auth.deviceId, msg, auth.signature, challenge.expiresAt);
  }

  private async verifyDevice(id: string, msg: string, signed: string, expires: number) {
    const [row] = this.sql("SELECT name,jwk FROM devices WHERE id=?", id);
    if (!row || expires <= Date.now()) throw Error("Unknown device");
    const jwk = JSON.parse(String(row.jwk));
    const pub = await crypto.subtle.importKey("jwk", jwk, algorithm, false, ["verify"]);
    const ok = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      signature(signed),
      encoder.encode(msg),
    );
    if (!ok || expires <= Date.now() || !this.authorized(id)) throw Error("Proof refused");
    this.sql("UPDATE devices SET seen=? WHERE id=? AND seen<?", Date.now(), id, Date.now() - 60_000);
    return { id, name: String(row.name) };
  }

  // Direct HTTP has no WebSocket challenge. Bind the device proof to this
  // exact request and atomically consume its nonce, including across restarts.
  claimDownload(header: string, target: string) {
    return this.claim(header,target,"WeaveFile","weave-file/1");
  }
  claimProject(header:string,target:string){
    return this.claim(header,target,"WeaveProject","weave-project/1");
  }
  private async claim(header:string,target:string,kind:string,version:string){
    if(!header.startsWith(kind+" "))throw Error("Unexpected proof");
    const match = /^(d-[\w-]{12})\.(\d{13})\.([\w-]{22})\.([\w-]{8,96})$/.exec(header.slice(kind.length+1));
    if (!match) throw Error("Missing proof");
    const [, id, time, nonce, signed] = match;
    if (Number(time) > Date.now() + 60000) throw Error("Invalid proof time");
    const expires = Number(time) + 60000;
    const msg = [version, this.id, id, time, nonce, target].join(" ");
    await this.verifyDevice(id, msg, signed, expires);
    this.atomic(() => {
      const now = Date.now();
      if (expires <= now || !this.authorized(id)) throw Error("Proof refused");
      this.sql("DELETE FROM download_proofs WHERE expires<=?", now);
      this.sql("INSERT INTO download_proofs VALUES(?,?)", nonce, expires);
    });
    // A live response prevents hibernation. Avoid a SQL read for each
    // transport fragment, but recheck after any device is revoked.
    const epoch = this.revocations;
    return () => this.revocations === epoch || this.authorized(id);
  }

  authorized(id: string) {
    return !!this.sql("SELECT 1 FROM devices WHERE id=?", id).length;
  }

  list(connected: (id: string) => number) {
    return this.sql("SELECT id,name,paired,seen FROM devices ORDER BY rowid").map(
      ({ id, name, paired, seen }) => ({
        id: String(id),
        name: String(name),
        pairedAt: Number(paired),
        lastSeenAt: Number(seen),
        connections: connected(String(id)),
      }),
    );
  }

  revoke(id: string) {
    this.sql("DELETE FROM devices WHERE id=?", id);
    this.revocations++;
  }
}
