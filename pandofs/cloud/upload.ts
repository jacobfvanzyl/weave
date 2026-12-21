import { stagePrivateUpload, type PrivateRepository } from "@pandofs/contracts/private";
import { TreeError } from "@pandofs/contracts/sdk";
import { inFlightMs } from "../../durable/cloud/worktree-progress.ts";
import type { UploadAck, Lease } from "../../durable/cloud/upload-lease.ts";
import { receive, refused, badFrame } from "../../durable/cloud/upload.ts";

// Queue *streams*, not materialized buffers. A newly free reader always
// accepts the oldest waiter regardless of the order of previous receipts.
export class Uploads {
  private sql: SqlStorage;
  private active = 0;
  private waiting: Array<() => void> = [];
  constructor(sql: SqlStorage) {
    this.sql = sql;
    sql.exec("CREATE TABLE IF NOT EXISTS upload_fences (owner TEXT PRIMARY KEY, through INTEGER)");
  }
  fence(owner: string, through: number) {
    this.sql.exec("DELETE FROM upload_fences WHERE through<?", Date.now());
    this.sql.exec(
      "INSERT INTO upload_fences VALUES(?,?) ON CONFLICT(owner) DO UPDATE SET through=max(through,excluded.through)",
      owner,
      through,
    );
  }
  private current(scope: Lease) {
    return (
      Date.now() < scope.grantExpires &&
      Date.now() < scope.expires + inFlightMs &&
      !this.sql
        .exec("SELECT 1 FROM upload_fences WHERE owner=? AND through>=?", scope.owner, scope.expires)
        .toArray().length
    );
  }

  async stage(
    lease: Lease,
    size: number,
    stream: ReadableStream<Uint8Array>,
    open: () => Promise<PrivateRepository>,
    acknowledge: (ack: UploadAck) => Promise<boolean>,
  ) {
    if (lease.expires <= Date.now() || !this.current(lease)) return refused(403);
    if (this.waiting.length >= 12) return refused(503);
    if (this.active >= 3) await new Promise<void>((resume) => this.waiting.push(resume));
    else this.active++;
    let ack: UploadAck;
    try {
      if (!this.current(lease)) return refused(403);
      const { action, body, progress } = await receive(stream, size, lease);
      const repo = await open();
      if (!this.current(lease)) return refused(403);
      const value = await stagePrivateUpload(repo, action, body);
      ack = { lease, value, kind: action.kind, progress };
    } catch (error) {
      if (!this.current(lease)) return refused(403);
      if (error instanceof TreeError) {
        if (error.code === "forbidden") return refused(403);
        if (error.code === "conflict") return refused(409);
        if (error.code === "limit") return refused(413);
        if (error.code === "invalid") return refused(400);
      }
      return refused(badFrame(error) ? 400 : 503);
    } finally {
      const resume = this.waiting.shift();
      if (resume) resume();
      else this.active--;
    }
    if (!this.current(lease) || !(await acknowledge(ack)) || !this.current(lease)) return refused(403);
    return Response.json({ value: ack.value }, { headers: { "Cache-Control": "private, no-store" } });
  }
}
