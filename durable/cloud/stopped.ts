// Files from a stopped Computer stay in the Compute ledger until the Tree
// verifies an exact publication. A competing save needs a separate, explicit
// owner action. A keeper never overwrites the person's current selection.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import type { Database } from "../../compute/engine/database.ts";
import type { Processes } from "../../compute/processes/index.ts";
import type { Copies, File } from "./checkout.ts";
import { blockedCapture, parse, validateCopy } from "./transfer.ts";
import { DirectoryPage, manifest, publish, path, type Selection, type Store } from "./replica/store.ts";

const hash = z.string().regex(/^[0-9a-f]{64}$/);
export const stopped = z.strictObject({
  operation: z.string().regex(/^computer-[a-zA-Z0-9_.-]{1,100}$/),
  revisionId: hash,
  digest: hash,
});
export const kept = stopped.extend({
  folder: z.string().regex(/^Recovered-[a-f0-9]{20}$/),
  revision: z.int().positive(),
});

function sha(bytes: Buffer | string) {
  return createHash("sha256").update(bytes).digest("hex");
}
export function initialize(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS kept_copies (
   original TEXT PRIMARY KEY, digest TEXT NOT NULL, origin TEXT NOT NULL,
   process TEXT UNIQUE NOT NULL, at_revision INTEGER NOT NULL,
   head TEXT NOT NULL, selection BLOB, fingerprint TEXT NOT NULL, published INTEGER)`);
}

export function staged(db: Database) {
  return db
    .prepare(
      `SELECT s.path,s.position,s.base,s.digest,s.data,s.operation,r.token,r.machine
       FROM staged s LEFT JOIN replica_runs r ON s.path=r.lease
       WHERE s.published IS NULL AND (s.data IS NOT NULL OR (r.sealed=1 AND r.token IS NOT NULL))`,
    )
    .get();
}

// This server-side selection is never accepted as input from an owner,
// device, or command. Only the stopped job can identify the stored token.
function stoppedSelection(db: Database, digest: string) {
  const row = staged(db);
  if (!row || row.digest !== digest || typeof row.token !== "string") throw Error("No pending replica");
  const proof = stopped.parse({ digest, operation: row.operation, revisionId: row.base });
  const selection: Selection = {
    base: { revision: Number(row.position), revisionId: proof.revisionId },
    staged: { operation: proof.operation, token: row.token },
  };
  return { proof, selection };
}

const rescuePage = z.discriminatedUnion("kind", [
  z.strictObject({ digest: hash, kind: z.literal("manifest"), cursor: z.string().max(8192).nullable() }),
  z.strictObject({
    digest: hash,
    kind: z.literal("files"),
    requests: z
      .array(
        z.strictObject({
          path,
          id: hash,
          offset: z.int().nonnegative(),
          length: z
            .int()
            .min(0)
            .max(4 << 20),
        }),
      )
      .min(1)
      .max(64),
  }),
]);

type StoreFor = (tree: string) => Copies & Store;

// The active Sprite directory may belong to a different Project, or no
// Project at all. Bind every rescue page to the command that owns the exit.
export async function rescueReplica(jobs: Processes, storeFor: StoreFor, raw: unknown) {
  const request = rescuePage.parse(raw);
  const { selection, proof } = stoppedSelection(jobs.store.db, request.digest);
  const store = storeFor(stoppedProcess(jobs, proof.operation).info.tree);
  if (request.kind === "manifest") return store.manifest({ ...selection, cursor: request.cursor });
  const files = await store.readFiles({ ...selection, requests: request.requests });
  return files.map(({ bytes, ...file }) => ({ ...file, data: Buffer.from(bytes).toString("base64") }));
}
function unpack(data: unknown, digest: unknown) {
  if (!(data instanceof Uint8Array)) throw Error("Missing snapshot");
  const bytes = Buffer.from(data);
  if (sha(bytes) !== digest) throw Error("Unverified snapshot");
  const files = parse(bytes);
  validateCopy(files);
  return { bytes, files };
}
export function snapshot(db: Database, digest: string) {
  const row = staged(db);
  if (!row || row.digest !== digest) throw Error("Missing snapshot");
  const proof = stopped.parse({ digest, operation: row.operation, revisionId: row.base });
  return { ...proof, ...unpack(row.data, digest) };
}
function pack(files: File[]) {
  validateCopy(files);
  const data = Buffer.from(
    JSON.stringify(files.map((f) => [f.path, Buffer.from(f.bytes).toString("base64"), f.executable])),
  );
  parse(data);
  return data;
}
function folder(operation: string) {
  return "Recovered-" + sha(operation).slice(0, 20);
}

export function detail(db: Database, id: string) {
  const record = db
    .prepare("SELECT original FROM kept_copies WHERE process=? AND published IS NOT NULL")
    .get(id);
  return record ? "Saved a separate copy in " + folder(String(record.original)) + "/." : "";
}

function stoppedProcess(jobs: Processes, operation: string) {
  const process = jobs.store
    .active(Date.now())
    .map((id) => jobs.store.read(id))
    .find((job) => {
      if (job.info.state !== "conflict") return false;
      const route = jobs.pool.process(job.caller, job.op);
      const receipt = route?.provider.reservation(route.key);
      return (
        receipt?.exit && !receipt.lost && receipt.handle && "computer-" + receipt.handle.id === operation
      );
    });
  if (!process) throw Error("No stopped Process");
  return process;
}

// A recovery ticket grants one more read of this stopped directory. It
// cannot authorize a new launch, change the base or replace staged bytes.
export function allowCapture(jobs: Processes, input: unknown) {
  const { ticket } = z.strictObject({ ticket: z.uuid() }).parse(input);
  const db = jobs.store.db;
  const blocked = blockedCapture(db);
  if (blocked?.ticket !== ticket) throw Error("Invalid capture ticket");
  stoppedProcess(jobs, String(blocked.operation));
  const granted = db
    .prepare("UPDATE collections SET remaining=1, ticket=? WHERE ticket=? AND remaining=0")
    .run(crypto.randomUUID(), ticket);
  if (Number(granted.changes) !== 1) throw Error("Invalid capture ticket");
}

// Only the exit-proven blocked job may settle this specific selection.
// Store the exact combined bytes and retry ID before crossing the RPC
// boundary. A confirmed conflict is the only reason to plan again.
export async function keepBoth(jobs: Processes, storeFor: StoreFor, input: unknown) {
  const proof = stopped.parse(input);
  const { operation, digest, revisionId } = proof;
  const { db } = jobs.store;
  const directory = folder(operation);
  const read = () => db.prepare("SELECT * FROM kept_copies WHERE original=?").get(operation);
  let intent = read();
  if (intent && (intent.origin !== revisionId || intent.digest !== digest)) throw Error("Approval mismatch");
  if (intent?.published) return kept.parse({ ...proof, folder: directory, revision: intent.published });
  const process = stoppedProcess(jobs, operation);
  const copies = storeFor(process.info.tree);
  if (staged(db)?.token) return keepReplica(jobs, copies, proof, process.info.id);
  const data = snapshot(db, digest);
  if (data.operation !== operation || data.revisionId !== revisionId) throw Error("Stale approval");
  if (!intent) {
    const base = await copies.current();
    const copy = await copies.checkout(base);
    if (
      copy.revisionId !== base.revisionId ||
      copy.revision !== base.revision ||
      copy.files.some((f) => f.path === directory || f.path.startsWith(directory + "/"))
    )
      throw Error("Recovery path unavailable");
    const about = {
      path: directory + "/source.json",
      bytes: new TextEncoder().encode(JSON.stringify(proof) + "\n"),
      executable: false,
    };
    const files = [
      ...copy.files,
      about,
      ...data.files.map((f) => ({ ...f, path: directory + "/files/" + f.path })),
    ];
    const bytes = pack(files);
    db.prepare("INSERT INTO kept_copies VALUES(?,?,?,?,?,?,?,?,NULL)").run(
      operation,
      digest,
      revisionId,
      process.info.id,
      base.revision,
      base.revisionId,
      bytes,
      sha(bytes),
    );
    intent = read()!;
  }
  const base = { revision: Number(intent.at_revision), revisionId: String(intent.head) };
  const selection = unpack(intent.selection, intent.fingerprint);
  const result = await copies.publish({
    base,
    files: selection.files,
    operation: "computer-keep-" + sha(JSON.stringify([proof, base, intent.fingerprint])),
  });
  if (result.kind === "conflict") {
    db.prepare("DELETE FROM kept_copies WHERE original=? AND published IS NULL").run(operation);
    throw Error("Latest files changed. Check the current revision before retrying.");
  }
  const revision = result.head.revision;
  jobs.store.atomic(() => {
    const changed = db
      .prepare(
        "UPDATE staged SET published=?,data=NULL WHERE operation=? AND digest=? AND base=? AND published IS NULL",
      )
      .run(revision, operation, digest, revisionId);
    if (Number(changed.changes) !== 1) throw Error("Staged files changed");
    db.prepare("UPDATE kept_copies SET published=?,selection=NULL WHERE original=?").run(revision, operation);
  });
  return kept.parse({ ...proof, folder: directory, revision });
}

async function keepReplica(jobs: Processes, store: Store, proof: z.infer<typeof stopped>, id: string) {
  const { db } = jobs.store;
  const { operation, digest, revisionId } = proof;
  const copy = stoppedSelection(db, digest);
  if (copy.proof.operation !== operation || copy.proof.revisionId !== revisionId)
    throw Error("Approval mismatch");
  const directory = folder(operation);
  const intent = db.prepare("SELECT * FROM kept_copies WHERE original=?").get(operation);
  const base = intent
    ? { revision: Number(intent.at_revision), revisionId: String(intent.head) }
    : await store.current();
  const keep = "computer-keep-" + sha(JSON.stringify([proof, base]));
  let token: string;
  if (intent) token = String(intent.fingerprint);
  else {
    await manifest(store, { base }, async (entries) => {
      if (entries.some((f) => f.path === directory || f.path.startsWith(directory + "/")))
        throw Error("Recovery path unavailable");
    });
    let previous: string | null = null;
    const proofOfFiles = await manifest(store, copy.selection, async (entries) => {
      for (let i = 0; i < entries.length;) {
        const directories = new DirectoryPage("write");
        let end = i;
        while (
          end < entries.length &&
          end - i < 128 &&
          directories.accept(directory + "/files/" + entries[end].path)
        )
          end++;
        if (end === i) throw Error("Recovery path unavailable");
        const changes = entries.slice(i, end).map((f) => ({
          kind: "copy" as const,
          path: directory + "/files/" + f.path,
          source: { ...copy.selection, path: f.path, id: f.id },
        }));
        previous = (await store.stage({ base, operation: keep, previous, changes })).token;
        i = end;
      }
    });
    if (proofOfFiles.digest !== digest) throw Error("Wrong stopped selection");
    const about = {
      kind: "put" as const,
      path: directory + "/source.json",
      executable: false,
      bytes: Buffer.from(JSON.stringify(proof) + "\n"),
    };
    token = (await store.stage({ base, operation: keep, previous, changes: [about] })).token;
    db.prepare("INSERT INTO kept_copies VALUES(?,?,?,?,?,?,NULL,?,NULL)").run(
      operation,
      digest,
      revisionId,
      id,
      base.revision,
      base.revisionId,
      token,
    );
  }
  const outcome = await publish(store, { base, operation: keep, token });
  if (outcome.kind === "conflict") {
    db.prepare("DELETE FROM kept_copies WHERE original=? AND published IS NULL").run(operation);
    throw Error("Latest files changed. Check the current revision before retrying.");
  }
  const revision = outcome.head.revision;
  jobs.store.atomic(() => {
    const changed = db
      .prepare(
        "UPDATE staged SET published=? WHERE operation=? AND digest=? AND base=? AND published IS NULL",
      )
      .run(revision, operation, digest, revisionId);
    if (Number(changed.changes) !== 1) throw Error("Staged files changed");
    // The retained directory matches the rescued revision's subfolder,
    // not the root. Reconcile explicitly on the next authorized launch.
    db.prepare(
      "UPDATE replicas SET revision=NULL,digest=? WHERE machine=(SELECT machine FROM replica_runs WHERE lease=(SELECT path FROM staged WHERE operation=?))",
    ).run(digest, operation);
    db.prepare("UPDATE kept_copies SET published=? WHERE original=?").run(revision, operation);
  });
  return kept.parse({ ...proof, folder: directory, revision });
}
