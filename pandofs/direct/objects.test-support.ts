import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { PendingBucket } from "@pandofs/contracts/pending";
export class Objects implements PendingBucket {
  bytes = new Map<string, Buffer>();
  failDelete = false;
  async get(k: string) {
    const b = this.bytes.get(k);
    if (!b) return null;
    return {
      etag: this.tag(b),
      size: b.length,
      body: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(b));
          c.close();
        },
      }),
    };
  }
  tag(b: Uint8Array) {
    return createHash("sha256").update(b).digest("hex");
  }
  async put(k: string, b: Uint8Array, { onlyIf: h, sha256 }: Parameters<PendingBucket["put"]>[2]) {
    const old = this.bytes.get(k);
    const etag = this.tag(b);
    assert.equal(Buffer.from(sha256).toString("hex"), etag);
    if (h.has("if-none-match") && old) return null;
    if (h.has("if-match") && (!old || h.get("if-match")!.replaceAll('"', "") !== this.tag(old))) return null;
    this.bytes.set(k, Buffer.from(b));
    return { etag };
  }
  async delete(k: string) {
    if (this.failDelete) throw Error("offline cleanup");
    this.bytes.delete(k);
  }
  async list() {
    return { objects: [...this.bytes.keys()], truncated: false };
  }
}
