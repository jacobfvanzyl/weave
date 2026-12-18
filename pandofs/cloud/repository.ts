import { Buffer } from "node:buffer";
import { digest, type BlobId, type DirectoryId } from "@pandofs/contracts";
import {
  decodeProposal,
  decodeState,
  encodeProposal,
  encodeState,
  revisionId,
  type RevisionId,
} from "@pandofs/contracts/revisions";
import type { Sql } from "../../durable/native/types.ts";
import {
  sample,
  type Base,
  type File,
  type Publication,
  type Outcome,
} from "../../durable/cloud/checkout.ts";
import { check, objects } from "./objects.ts";

const current = "pfs-current-v1";
const marker = "pandofs.dev";
const label = Buffer.from("PFS1 unencrypted\n");
const pin = (operation: string) => "pfs-operation-v1-" + digest("blob", Buffer.from(operation));
type Head = Base & { state: BlobId; root: DirectoryId; revisionId: RevisionId; operation: string };
export const matches = (a: Base, b: Base) => a.revision === b.revision && a.revisionId === b.revisionId;
const ref = (entry: Head) => ({ revision: entry.revision, revisionId: entry.revisionId });

export function repository(bucket: R2Bucket, sql: Sql) {
  const store = objects(bucket);
  sql(`CREATE TABLE IF NOT EXISTS revisions(
    revision INTEGER PRIMARY KEY, revisionId TEXT UNIQUE, root TEXT, state TEXT UNIQUE, operation TEXT UNIQUE)`);
  sql("CREATE TABLE IF NOT EXISTS advancing(id INTEGER PRIMARY KEY CHECK(id=1), state TEXT)");
  const find = (column: "operation" | "revisionId" | "revision", value: number | string) =>
    sql("SELECT * FROM revisions WHERE " + column + "=?", value)[0] as Head | undefined;
  function latest() {
    return sql("SELECT * FROM revisions ORDER BY revision DESC LIMIT 1")[0] as Head | undefined;
  }
  async function anchor(root: DirectoryId, operation: string, base: Head | undefined, etag?: string) {
    const proposal = await store.put(
      "blob",
      encodeProposal({
        format: "PFP1",
        operation,
        changes: [{ tree: sample, base: base?.revisionId ?? null, source: null, root }],
      }),
    );
    await store.immutable(pin(operation), Buffer.from(proposal));
    const state = await store.put(
      "blob",
      encodeState({ format: "PFH1", previous: base?.state ?? null, proposal }),
    );
    // The proposed state must survive a crash before the current reference
    // is installed. A restart can accept just that successor, never a fork.
    sql("INSERT OR REPLACE INTO advancing VALUES(1,?)", state);
    const condition = etag
      ? new Headers({ "If-Match": '"' + etag + '"' })
      : new Headers({ "If-None-Match": "*" });
    await bucket.put(current, state, { onlyIf: condition });
    const result = await observe();
    check(result?.head.state === state, "conflict");
    return result.head;
  }

  async function observe() {
    const before = latest();
    const pointer = await store.read(current, 64);
    if (!pointer) {
      check(!before, "conflict");
      return;
    }
    const state = pointer.data.toString() as BlobId;
    check(/^[0-9a-f]{64}$/.test(state));
    if (before?.state === state) return { head: before, etag: pointer.etag };
    check(sql("SELECT state FROM advancing WHERE id=1")[0]?.state === state, "conflict");
    const link = decodeState(await store.get("blob", state));
    check(link.previous === (before?.state ?? null));
    const proposal = decodeProposal(await store.get("blob", link.proposal));
    const [change] = proposal.changes;
    check(
      proposal.format === "PFP1" &&
        proposal.changes.length === 1 &&
        change.tree === sample &&
        change.base === (before?.revisionId ?? null) &&
        change.source === null,
    );
    check((await store.read(pin(proposal.operation), 64))?.data.toString() === link.proposal);
    await store.unpack(change.root);
    const head: Head = {
      revision: (before?.revision ?? 0) + 1,
      revisionId: revisionId(link.proposal, sample),
      root: change.root,
      state,
      operation: proposal.operation,
    };
    sql(
      "INSERT INTO revisions VALUES(?,?,?,?,?)",
      head.revision,
      head.revisionId,
      head.root,
      head.state,
      head.operation,
    );
    sql("DELETE FROM advancing");
    return { head, etag: pointer.etag };
  }

  async function open() {
    const exists = await store.read(marker, label.length);
    if (exists) check(exists.data.equals(label));
    else {
      check(!latest() && !(await bucket.list({ limit: 1 })).objects.length, "conflict");
      await store.immutable(marker, label);
    }
    const session = await observe();
    if (session) return session;
    const files: File[] = [
      { path: "notes", bytes: Buffer.from("an example\n"), executable: false },
      { path: "src/main.txt", bytes: Buffer.from("synthetic\n"), executable: false },
    ];
    await anchor(await store.pack(files), "initial", undefined);
    return (await observe())!;
  }

  async function publish({ base, files, operation }: Publication): Promise<Outcome> {
    const { head, etag } = await open();
    const receipt = find("operation", operation);
    if (receipt) {
      check(
        matches(base, find("revision", receipt.revision - 1) ?? head) && receipt.revision > 1,
        "conflict",
      );
      check(receipt.root === (await store.pack(files)), "conflict");
      return { kind: "published", head: ref(receipt) };
    }
    if (!matches(head, base)) return { kind: "conflict" };
    const root = await store.pack(files);
    return { kind: "published", head: ref(await anchor(root, operation, head, etag)) };
  }
  async function checkout(base: Base) {
    const { head } = await open();
    check(matches(head, base), "conflict");
    const { files } = await store.unpack(head.root);
    return { ...ref(head), files: files.map((f) => ({ ...f, bytes: new Uint8Array(f.bytes) })) };
  }
  return {
    open,
    publish,
    checkout,
    find,
    unpack: store.unpack,
    changes: (after: number) =>
      sql("SELECT revisionId FROM revisions WHERE revision>? ORDER BY revision LIMIT 129", after).map(
        (row) => String(row.revisionId) as RevisionId,
      ),
  };
}
