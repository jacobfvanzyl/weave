// Opt-in, local-only end-to-end helper load. Run with a dedicated TMPDIR.
// File count and content are real. The upstream range store is synthetic,
// so this measures disk and wire work, not R2, provider cost or latency.
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { basename, join } from "node:path";
import { mkdir, mkdtemp, readFile, rm, statfs, writeFile } from "node:fs/promises";
import { source, privateSession } from "./replica.ts";
import { replica } from "../replica/transfer.ts";
import { sha, type Store, type Entry } from "../replica/store.ts";
import { initializeTransfers } from "../transfer.ts";
import { TransferPending } from "../../../compute/engine/receipts.ts";

const count = 100000;
const total = 10 * 2 ** 30;
const dir = process.env.TMPDIR;
if (!dir || process.argv[2] !== "--large")
  throw Error("Set TMPDIR and pass --large for the local 10 GiB test");
const fs = await statfs(dir);
assert.ok(fs.bavail * fs.bsize > total * 2);
const cwd = await mkdtemp(join(dir, "weave-replica-scale-"));
const db = new DatabaseSync(":memory:");
try {
  const start = performance.now();
  const log = (phase: string) =>
    console.log(
      JSON.stringify({
        phase,
        seconds: +((performance.now() - start) / 1000).toFixed(3),
        received,
        sent,
        pulled,
        pushed,
      }),
    );
  let sent = 0,
    manifests = 0,
    received = 0,
    pulled = 0,
    pushed = 0;
  const files: Entry[] = [];
  const file = (i: number) => {
    const bytes = Buffer.alloc(Math.floor(total / count) + Number(i < total % count), i % 251);
    bytes.writeUInt32BE(i);
    return bytes;
  };
  for (let i = 0; i < count; i++) {
    const name = String(i).padStart(6, "0");
    const bytes = file(i);
    files.push({
      path: "d/" + name.slice(0, 3) + "/" + name,
      id: sha(bytes),
      size: bytes.length,
      executable: i % 17 === 2,
    });
  }
  assert.equal(
    files.reduce((n, f) => n + f.size, 0),
    total,
  );
  log("source");
  const one = { revision: 1, revisionId: sha("genesis") };
  const two = { revision: 2, revisionId: sha("change") };
  let head = one;
  const store: Store = {
    async current() {
      return head;
    },
    async manifest({ cursor }) {
      manifests++;
      const at = Number(cursor ?? 0);
      return { files: files.slice(at, at + 512), next: at + 512 < files.length ? String(at + 512) : null };
    },
    async readFiles({ requests }) {
      return requests.map((r) => {
        const n = Number(basename(r.path));
        const bytes = file(n);
        assert.equal(bytes.length, r.length);
        pulled += bytes.length;
        return { ...files[n], offset: r.offset, bytes };
      });
    },
    async stagePart() {
      throw Error("unexpected part");
    },
    async stage({ changes }) {
      assert.equal(changes.length, 1);
      const c = changes[0];
      assert.ok(c.kind === "put");
      assert.equal(c.path, "new");
      assert.equal(Buffer.from(c.bytes).toString(), "hello");
      pushed += c.bytes.length;
      return { token: sha("stage") };
    },
    async commit() {
      head = two;
      return { kind: "published", head };
    },
    async proof() {
      return head;
    },
  };
  initializeTransfers(db, true);
  const peer = () => replica(db, store, "private", source);
  const session = privateSession(
    cwd,
    (frame) => (sent += frame.length),
    (frame) => (received += frame.length),
  );
  async function capture(key: string, revision: number, operation: string) {
    let left = Infinity;
    for (;;) {
      try {
        return await peer().capture(key, revision, operation, session);
      } catch (error) {
        if (!(error instanceof TransferPending)) throw error;
        assert.ok(error.remaining >= 0 && error.remaining < left);
        left = error.remaining;
        log("pending changes " + left);
      }
    }
  }
  // Fresh orchestration and helper for every completed transfer step.
  let missing = count;
  for (;;) {
    try {
      await peer().install("first", 1, session);
      break;
    } catch (error) {
      if (!(error instanceof TransferPending)) throw error;
      assert.ok(error.remaining >= 0 && error.remaining < missing);
      missing = error.remaining;
      log("remaining " + missing);
      assert.equal(db.prepare("SELECT * FROM staged").get(), undefined);
    }
  }
  assert.ok(missing < count);
  assert.equal(manifests, Math.ceil(count / 512));
  assert.equal(pulled, total);
  log("installed");
  const work = join(cwd, basename(peer().directory));
  await mkdir(join(work, "node_modules"));
  await writeFile(join(work, "node_modules", "cache"), "cached");
  await writeFile(join(work, "new"), "hello");
  assert.equal(await capture("first", 1, "edit"), 2);
  assert.equal(pushed, 5);
  log("published");
  await peer().install("second", 2, session);
  log("warm");
  assert.equal(await readFile(join(work, "node_modules", "cache"), "utf8"), "cached");
  assert.equal(await capture("second", 2, "none"), 2);
  assert.equal(manifests, Math.ceil(count / 512));
  assert.equal(pulled, total);
  assert.equal(pushed, 5);
  log("unchanged");
} finally {
  db.close();
  await rm(cwd, { recursive: true, force: true });
}
