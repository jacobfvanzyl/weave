import { Buffer } from "node:buffer";
import { z } from "zod";
import { PublicationConflict } from "../../../compute/contract/index.ts";
import rules from "../../../pandofs/paths.json" with { type: "json" };
import type { Database } from "../../../compute/engine/database.ts";
import { TransferPending } from "../../../compute/engine/receipts.ts";
import { blockSize, type ReplicaSession, type Talk } from "../../../compute/engine/sprites/stream.ts";
import type { Base } from "../checkout.ts";
import { watchCopy } from "./progress.ts";
import {
  entry,
  hash,
  path,
  sha,
  manifest,
  publish,
  readBlocks,
  type Block,
  type Entry,
  type Change,
  type Store,
} from "./store.ts";

const stats = z.strictObject({
  digest: hash,
  files: z.int().min(0).max(131072),
  bytes: z
    .int()
    .min(0)
    .max(32 * 2 ** 30),
});
const opened = stats.extend({ delta: z.literal(1).optional() });
const delta = z.strictObject({
  from: hash,
  to: hash,
  root: hash,
  remove: z.array(path).max(1024),
  files: z.array(entry).max(1024),
});
const count = z.int().min(0).max(262144);

// Leave room in each alarm for the index, the end of a split file, a
// verification scan and a clean helper shutdown. Yield only at a completed
// file or a durable publication token, never inside a command.
function windowFor(requests: number) {
  const deadline = Date.now() + 7 * 60_000;
  return (pages = 1) => (requests -= pages) <= 0 || Date.now() >= deadline;
}

export function initializeReplica(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS replicas (
    machine TEXT PRIMARY KEY, folder TEXT UNIQUE, revision TEXT, digest TEXT, applying INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS replica_runs (
    lease TEXT PRIMARY KEY, machine TEXT, initial TEXT, token TEXT, cursor INTEGER DEFAULT 0,
    sealed INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS replica_parts (
    lease TEXT PRIMARY KEY, path TEXT, id TEXT, receipts TEXT);
    CREATE TABLE IF NOT EXISTS replica_plans (
    machine TEXT PRIMARY KEY, revision TEXT, digest TEXT);
    CREATE TABLE IF NOT EXISTS replica_progress (
      lease TEXT PRIMARY KEY, phase TEXT, counters TEXT);
    CREATE TABLE IF NOT EXISTS replica_downloads (
    machine TEXT PRIMARY KEY, revision TEXT, path TEXT, id TEXT, hashes TEXT);`);
}

async function control(talk: Talk, header: object, body?: Uint8Array) {
  const answer = await talk(header, body);
  if (answer.body.length) throw Error("Unexpected replica output");
  return answer.value;
}
function required(value: unknown) {
  if (value !== true) throw Error("Unconfirmed replica action");
}

async function sendIndex(store: Store, base: Base, talk: Talk) {
  // PandoFS and the machine have different page limits. Coalesce several
  // directory scans in one bounded header, including for older receivers.
  let queued: Entry[] = [];
  let size = 0;
  async function flush() {
    if (!queued.length) return;
    required(await control(talk, { kind: "manifest", files: queued }));
    queued = [];
    size = 0;
  }
  const result = await manifest(store, { base }, async (files) => {
    const bytes = Buffer.byteLength(JSON.stringify(files));
    if (size + bytes > 960 << 10 || queued.length + files.length > 4096) await flush();
    queued.push(...files);
    size += bytes;
  });
  await flush();
  return result;
}

// Never use an untrusted sidecar as a delta source. The helper has
// already scanned the actual files. Its digest must match our last seal
// for this exact Computer and Working Tree. A new root proof from the Tree
// binds the reconstructed selection, including deletions and mode bits.
async function overlay(
  store: Store,
  talk: Talk,
  start: z.infer<typeof opened>,
  prior: Record<string, unknown>,
  base: Base,
) {
  if (
    !start.delta ||
    !store.attachmentDelta ||
    prior.applying ||
    prior.digest !== start.digest ||
    !prior.revision ||
    prior.revision === base.revisionId
  )
    return;
  const from = hash.parse(prior.revision);
  const patch = await store.attachmentDelta(from, base.revisionId);
  if (!patch) return;
  const { from: original, to, root, files, remove } = delta.parse(patch);
  if (original !== from || to !== base.revisionId) throw Error("Wrong attachment revisions");
  return hash.parse(
    await control(talk, {
      kind: "overlay",
      previous: start.digest,
      root,
      files,
      remove,
    }),
  );
}

async function installMissing(
  db: Database,
  key: string,
  machine: string,
  store: Store,
  base: Base,
  talk: Talk,
  digest: string,
  checkpoint: ReturnType<typeof windowFor>,
) {
  const missing = count.parse(await control(talk, { kind: "prepare", digest }));
  const report = watchCopy(db, key, "install", missing);
  report(0, 0);
  let remaining = missing;
  for (let offset = 0; offset < missing;) {
    const files = z
      .array(entry)
      .min(1)
      .max(Math.min(missing - offset, 4096))
      .parse(await control(talk, { kind: "needs", offset, limit: 4096 }));
    const transfer = async (items: Entry[], offset = 0, hashes?: string[]) => {
      const write = async (blocks: Block[], pause: boolean) => {
        const slices = blocks.map((b) => [b.path, b.offset, b.bytes.byteLength]);
        required(await control(talk, { kind: "write", slices }, Buffer.concat(blocks.map((b) => b.bytes))));
        if (hashes) {
          const b = blocks[0];
          if (b.offset + b.bytes.byteLength < b.size) {
            hashes.push(sha(b.bytes));
            db.prepare("INSERT OR REPLACE INTO replica_downloads VALUES(?,?,?,?,?)").run(
              machine,
              base.revisionId,
              b.path,
              b.id,
              JSON.stringify(hashes),
            );
          }
        }
        // A split file always travels alone. Intermediate ranges have
        // their own receipts, but still hold an open file on the helper.
        const last = blocks.at(-1)!;
        const complete = last.offset + last.bytes.length === last.size;
        if (complete) remaining -= blocks.length;
        report(
          missing - remaining,
          blocks.reduce((n, b) => n + b.bytes.byteLength, 0),
        );
        if (complete && pause) throw new TransferPending(remaining);
      };

      // Overlap ONE immutable packed read with a pending machine ACK.
      // Never pipeline socket writes, checkpoint boundaries or split-file
      // receipts. Drain before releasing the session even if the read fails.
      let pending: Promise<void> | undefined;
      async function drain() {
        const previous = pending;
        pending = undefined;
        await previous;
      }
      try {
        await readBlocks(
          store,
          { base },
          items,
          async (blocks) => {
            await drain();
            const pause = checkpoint();
            if (!store.readPack || hashes || pause) return write(blocks, pause);
            pending = write(blocks, false);
            // A failed write must wait for the in-flight read to settle.
            void pending.catch(() => {});
          },
          offset,
        );
      } finally {
        await drain();
      }
    };
    let first = 0;
    for (const [i, file] of files.entries()) {
      if (file.size <= blockSize) continue;
      if (first < i) await transfer(files.slice(first, i));
      const partial = db.prepare("SELECT * FROM replica_downloads WHERE machine=?").get(machine);
      const hashes =
        partial?.revision === base.revisionId && partial.path === file.path && partial.id === file.id
          ? z
              .array(hash)
              .max(Math.floor((file.size - 1) / blockSize))
              .parse(JSON.parse(String(partial.hashes)))
          : [];
      const verified = z
        .int()
        .min(0)
        .max(hashes.length)
        .parse(await control(talk, { kind: "resume", path: file.path, hashes }));
      await transfer([file], verified * blockSize, hashes.slice(0, verified));
      first = i + 1;
    }
    if (first < files.length) await transfer(files.slice(first));
    offset += files.length;
  }
}

const del = z.strictObject({ kind: z.literal("delete"), path });
const chmod = z.strictObject({ kind: z.literal("chmod"), path, executable: z.boolean() });
const put = entry.extend({ kind: z.enum(["put", "parts"]) });
const copy = z.strictObject({ kind: z.literal("copy"), path, id: hash, source: path });
const page = z
  .array(z.discriminatedUnion("kind", [del, chmod, put, copy]))
  .min(1)
  .max(128);

async function collectPage(
  db: Database,
  key: string,
  talk: Talk,
  store: Store,
  base: Base,
  operation: string,
  offset: number,
) {
  const { value, body } = await talk({ kind: "changes", offset });
  const entries = page.parse(value);
  const changes: Change[] = [];
  let pos = 0;
  for (const item of entries) {
    if (item.kind === "delete" || item.kind === "chmod") {
      changes.push(item);
    } else if (item.kind === "copy") {
      changes.push({ kind: "copy", path: item.path, source: { base, path: item.source, id: item.id } });
    } else if (item.kind === "parts") {
      if (entries.length !== 1 || item.size <= blockSize) throw Error("Wrong replica part");
      const saved = db.prepare("SELECT * FROM replica_parts WHERE lease=?").get(key);
      if (saved && (saved.id !== item.id || saved.path !== item.path)) throw Error("Stopped file changed");
      const parts = saved
        ? z
            .array(hash)
            .max(Math.ceil(item.size / blockSize))
            .parse(JSON.parse(String(saved.receipts)))
        : [];
      // The service verifies the complete SHA-256 and the ordered, scoped
      // part receipts on assembly, including across fresh Compute isolates.
      for (let start = parts.length * blockSize; start < item.size; start += blockSize) {
        const length = Math.min(blockSize, item.size - start);
        const packet = await talk({ kind: "part", path: item.path, offset: start, length });
        if (packet.value !== true || packet.body.length !== length) throw Error("Incomplete file");
        const { part } = await store.stagePart({
          operation,
          base,
          path: item.path,
          index: parts.length,
          bytes: packet.body,
        });
        parts.push(hash.parse(part));
        db.prepare("INSERT OR REPLACE INTO replica_parts VALUES(?,?,?,?)").run(
          key,
          item.path,
          item.id,
          JSON.stringify(parts),
        );
      }
      changes.push({ ...item, kind: "parts", parts });
    } else {
      const bytes = body.subarray(pos, pos + item.size);
      pos += item.size;
      if (bytes.length !== item.size || sha(bytes) !== item.id) throw Error("Wrong stopped file");
      changes.push({ kind: "put", path: item.path, executable: item.executable, bytes });
    }
  }
  if (pos !== body.length) throw Error("Unexpected file data");
  return changes;
}

// All durable data here is metadata. A stage token identifies immutable
// objects in private storage. The stopped replica survives every uncertain
// page and the exact same base and page are used after a lost response.
export function replica(
  db: Database,
  store: Store,
  machine: string,
  source: string,
  requests = 512,
  permanent = false,
  applied?: (revision: number) => void,
) {
  initializeReplica(db);
  db.prepare("INSERT OR IGNORE INTO replicas(machine,folder) VALUES(?,?)").run(
    machine,
    "weave-work-" + crypto.randomUUID(),
  );
  const cache = () => db.prepare("SELECT * FROM replicas WHERE machine=?").get(machine)!;
  const name = String(cache().folder);
  if (!/^weave-work-[a-f0-9-]{36}$/.test(name)) throw Error("Invalid replica path");
  const open = async (talk: Talk, mode: "install" | "capture") =>
    opened.parse(await control(talk, { kind: "open", mode, name, rules, delta: 1 }));
  const saved = (key: string) => db.prepare("SELECT * FROM staged WHERE path=?").get(key);
  const run = (key: string) => db.prepare("SELECT * FROM replica_runs WHERE lease=?").get(key)!;
  const atomic = <T>(f: () => T) => (db.transactionSync ? db.transactionSync(f) : f());

  return {
    source,
    directory: "/var/tmp/" + name,
    async install(key: string, at: number, session: ReplicaSession, preload = false) {
      const checkpoint = windowFor(requests);
      const base = await store.current();
      if (base.revision !== at) throw new PublicationConflict();
      const prior = cache();
      const installed = await session(async (talk) => {
        const start = await open(talk, "install");
        const unexpected = permanent
          ? prior.digest
            ? prior.digest !== start.digest
            : start.files > 0
          : !prior.applying && prior.digest && start.files && prior.digest !== start.digest;
        if (unexpected && !prior.applying) throw Error("Unexpected local changes on the idle Computer");
        let approved = start.digest;
        if (prior.applying || prior.revision !== base.revisionId || prior.digest !== approved) {
          // A partial checkout can reuse the target manifest, never a
          // previous scan. Treat the local copy as an untrusted cache.
          const plan = prior.applying
            ? db
                .prepare("SELECT digest FROM replica_plans WHERE machine=? AND revision=?")
                .get(machine, base.revisionId)
            : null;
          const cached = plan && hash.parse(plan.digest);
          const loaded =
            cached &&
            (cached === start.digest || (await control(talk, { kind: "load", digest: cached })) === true);
          approved = loaded
            ? cached
            : ((await overlay(store, talk, start, prior, base)) ??
              (await sendIndex(store, base, talk)).digest);
          if (approved !== start.digest) {
            // After a lost seal, accept only a complete checkout identical
            // to the approved manifest. Never resume over unverified edits.
            if (unexpected) throw Error("Unexpected local changes on the idle Computer");
            // No command has been dispatched. Partial installs are safe to
            // resume from a fresh scan even when the request is interrupted.
            db.prepare("UPDATE replicas SET applying=1 WHERE machine=?").run(machine);
            try {
              await installMissing(db, key, machine, store, base, talk, approved, checkpoint);
            } catch (error) {
              // Finish the authenticated exchange before accepting a pause.
              if (error instanceof TransferPending) {
                if (!loaded) required(await control(talk, { kind: "remember" }));
                if (permanent) {
                  // The next page must start from the same private checkout.
                  // Never interpret a deletion while paused as a cold cache.
                  const checkpoint = stats.parse(await control(talk, { kind: "snapshot" }));
                  db.prepare("UPDATE replicas SET digest=? WHERE machine=?").run(checkpoint.digest, machine);
                }
                return { pending: error, approved };
              }
              throw error;
            }
          }
        }
        const final = stats.parse(await control(talk, { kind: "seal", digest: approved }));
        if (final.digest !== approved) throw Error("Unconfirmed replica");
        return approved;
      });
      if (typeof installed !== "string") {
        db.prepare("INSERT OR REPLACE INTO replica_plans VALUES(?,?,?)").run(
          machine,
          base.revisionId,
          installed.approved,
        );
        throw installed.pending;
      }
      atomic(() => {
        const previous = saved(key);
        if (
          previous &&
          (previous.position !== at ||
            previous.base !== base.revisionId ||
            previous.operation ||
            run(key).initial !== installed)
        )
          throw new PublicationConflict();
        db.prepare("UPDATE replicas SET revision=?,digest=?,applying=0 WHERE machine=?").run(
          base.revisionId,
          installed,
          machine,
        );
        db.prepare("DELETE FROM replica_downloads WHERE machine=?").run(machine);
        db.prepare("DELETE FROM replica_plans WHERE machine=?").run(machine);
        db.prepare("DELETE FROM replica_progress WHERE lease=?").run(key);
        if (preload) return;
        applied?.(at);
        if (previous) return;
        db.prepare("INSERT INTO staged(path,position,base) VALUES(?,?,?)").run(key, at, base.revisionId);
        db.prepare("INSERT INTO replica_runs(lease,machine,initial) VALUES(?,?,?)").run(
          key,
          machine,
          installed,
        );
      });
    },

    async capture(key: string, at: number, id: string, session: ReplicaSession): Promise<number> {
      const row = saved(key);
      const operation = "computer-" + id;
      const state = run(key);
      if (
        !row ||
        !state ||
        state.machine !== machine ||
        row.position !== at ||
        (row.operation && row.operation !== operation)
      )
        throw new PublicationConflict();
      if (row.published) return Number(row.published);
      const base = { revision: at, revisionId: String(row.base) };
      if (!state.sealed) {
        const checkpoint = windowFor(requests);
        db.prepare("INSERT OR IGNORE INTO collections(path,operation,remaining,ticket) VALUES(?,?,2,?)").run(
          key,
          operation,
          crypto.randomUUID(),
        );
        const claimed = db
          .prepare(
            "UPDATE collections SET remaining=remaining-1 WHERE path=? AND operation=? AND remaining>0",
          )
          .run(key, operation);
        if (!claimed.changes) throw new PublicationConflict();
        try {
          const paused = await session(async (talk) => {
            const stopped = await open(talk, "capture");
            if (row.digest && row.digest !== stopped.digest) throw Error("Stopped copy changed");
            db.prepare("UPDATE staged SET operation=?,digest=? WHERE path=?").run(
              operation,
              stopped.digest,
              key,
            );
            if (stopped.digest !== state.initial) {
              if ((await control(talk, { kind: "load", digest: state.initial })) !== true) {
                if ((await sendIndex(store, base, talk)).digest !== state.initial)
                  throw Error("Unverified baseline");
              }
              const total = count.parse(await control(talk, { kind: "diff", digest: state.initial }));
              let cursor = Number(state.cursor);
              const report = watchCopy(db, key, "capture", total, cursor);
              let previous = state.token == null ? null : String(state.token);
              if (!total || cursor > total || (cursor === 0) !== (previous === null))
                throw Error("Unverified delta");
              while (cursor < total) {
                const changes = await collectPage(db, key, talk, store, base, operation, cursor);
                if (cursor + changes.length > total) throw Error("Invalid change page");
                const result = await store.stage({ base, operation, previous, changes });
                cursor += changes.length;
                previous = result.token;
                atomic(() => {
                  db.prepare("UPDATE replica_runs SET cursor=?,token=? WHERE lease=?").run(
                    cursor,
                    previous,
                    key,
                  );
                  if (changes[0].kind === "parts")
                    db.prepare("DELETE FROM replica_parts WHERE lease=?").run(key);
                });
                const cost = 1 + (changes[0].kind === "parts" ? changes[0].parts.length : 0);
                report(
                  cursor,
                  changes.reduce(
                    (n, c) => n + (c.kind === "put" ? c.bytes.byteLength : c.kind === "parts" ? c.size : 0),
                    0,
                  ),
                );
                if (checkpoint(cost)) return new TransferPending(total - cursor);
              }
            }
            const final = stats.parse(await control(talk, { kind: "confirm" }));
            if (final.digest !== stopped.digest) throw Error("Stopped copy changed");
          });
          if (paused) {
            // The private cursor advanced and the collector stopped cleanly.
            // Return only this attempt. Failures still consume their budget.
            db.prepare("UPDATE collections SET remaining=remaining+1 WHERE path=? AND operation=?").run(
              key,
              operation,
            );
            throw paused;
          }
          // The helper exited and Fly confirmed the cold stop. Commit can
          // now retry indefinitely without waking or executing on the VM.
          db.prepare("UPDATE replica_runs SET sealed=1 WHERE lease=?").run(key);
        } catch (error) {
          if (!db.prepare("SELECT remaining FROM collections WHERE path=?").get(key)?.remaining)
            throw new PublicationConflict();
          throw error;
        }
      }
      const token = run(key).token;
      const digest = String(saved(key)!.digest);
      let head = base;
      if (token) {
        const result = await publish(store, { base, operation, token: String(token) });
        if (result.kind !== "published") throw new PublicationConflict();
        head = result.head;
      } else if (digest !== state.initial) throw new PublicationConflict();
      atomic(() => {
        db.prepare("UPDATE replicas SET revision=?,digest=? WHERE machine=?").run(
          head.revisionId,
          digest,
          machine,
        );
        db.prepare("UPDATE staged SET published=? WHERE path=?").run(head.revision, key);
        db.prepare("DELETE FROM replica_progress WHERE lease=?").run(key);
        applied?.(head.revision);
      });
      return head.revision;
    },
  };
}

export type Replica = ReturnType<typeof replica>;
