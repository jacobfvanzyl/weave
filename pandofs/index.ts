// This module is opt-in. Only the trusted supervisor has a replica path.
// File-only callers need a scoped SDK client, never a Host or a lease.
import { isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { TreeClient, TreeError, digest, type RevisionId } from "@pandofs/contracts/sdk";
import type { WriterReplica } from "../durable/compute/leased.ts";
import type { ReservationProof } from "../durable/compute/receipts.ts";
import { PublicationConflict, SpawnRefused } from "../protocol/compute/index.ts";
import { storeSpec, type Repository } from "./repository.ts";
import { invoke } from "./helper.ts";
export { PermanentAttachments, type PermanentAttachment, type ConflictReview } from "./attachments.ts";
export type { CopyOwner, CopyRequest } from "./copies.ts";
export { TreeCatalog, type ImportRequest, type CatalogEntry } from "./catalog.ts";
export { TreeClient, TreeError, type Repository };
export { nativeFiles, type FileGrant } from "./files.ts";
export { HostProvider } from "../durable/compute/host.ts";
export { commands, shellService } from "../durable/compute/commands.ts";
export {
  reviewEnvironment,
  resolveEnvironment,
  type Requirements,
  type ProjectTrust,
} from "../durable/compute/environment.ts";

export class WorkingTree {
  readonly client: TreeClient;
  #db: DatabaseSync;
  constructor(client: TreeClient, db: DatabaseSync) {
    this.client = client;
    this.#db = db;
    db.exec(`CREATE TABLE IF NOT EXISTS pando_revisions(
      tree TEXT, position INTEGER, revision TEXT NOT NULL,
      PRIMARY KEY(tree,position), UNIQUE(tree,revision))`);
  }
  // Weave's revision is the 1-based position in accepted per-tree history.
  // Never truncate a hash, substitute the most recent ID or renumber on restart.
  id(position: number): RevisionId {
    const row = this.#db
      .prepare("SELECT revision FROM pando_revisions WHERE tree=? AND position=?")
      .get(this.client.tree, position);
    if (typeof row?.revision !== "string") throw Error("Unobserved Working Tree revision");
    return row.revision as RevisionId;
  }

  async position(revision: RevisionId): Promise<number> {
    const tree = this.client.tree;
    const cached = this.#db
      .prepare("SELECT position FROM pando_revisions WHERE tree=? AND revision=?")
      .get(tree, revision);
    if (cached) return Number(cached.position);
    let n = Number(
      this.#db.prepare("SELECT max(position) AS n FROM pando_revisions WHERE tree=?").get(tree)!.n,
    );
    for (;;) {
      const page = await this.changes(n);
      for (const item of page.revisions) {
        if (item.revision === revision) return item.position;
        n = item.position;
      }
      if (!page.more || !page.revisions.length) throw Error("Missing accepted revision");
    }
  }

  // Keep the cursor at the last delivered revision. A reconnect can replay
  // from it, including revisions already indexed by another concurrent reader.
  async changes(after: number, waitMs = 0, signal?: AbortSignal) {
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(waitMs) ||
      waitMs < 0 ||
      waitMs > 5000
    )
      throw Error("Invalid Working Tree change request");
    const page = await this.client.request(
      { kind: "changes", after: after ? this.id(after) : null, waitMs },
      signal,
    );
    const insert = this.#db.prepare("INSERT OR IGNORE INTO pando_revisions VALUES (?,?,?)");
    const revisions = page.revisions.map((revision, index) => {
      const position = after + index + 1;
      insert.run(this.client.tree, position, revision);
      if (this.id(position) !== revision) throw Error("Divergent Working Tree history");
      return { position, revision };
    });
    return { revisions, more: page.more };
  }
  async head() {
    const { revision, conflict } = await this.client.request({ kind: "head" });
    if (conflict) throw new PublicationConflict("Resolve Working Tree conflicts first");
    return this.position(revision);
  }

  async read(position: number, path: string) {
    const revision = this.id(position);
    const { node } = await this.client.request({ kind: "stat", path, revision });
    if (node.kind !== "file") throw Error("Expected a file");
    if (node.size > 8 * 1024 * 1024) throw Error("Use scoped range reads for files over 8 MiB");
    const bytes = Buffer.alloc(node.size);
    for (let offset = 0; offset < bytes.length; offset += 256 * 1024) {
      const length = Math.min(bytes.length - offset, 256 * 1024);
      const page = await this.client.request({ kind: "read", revision, path, offset, length });
      if (page.id !== node.id || page.size !== node.size) throw Error("Changed file identity");
      Buffer.from(page.hex, "hex").copy(bytes, offset);
    }
    if (digest("blob", bytes) !== node.id) throw Error("Invalid file");
    return bytes;
  }

  // The original approved base and operation are mandatory even on retry.
  async edit(position: number, path: string, bytes: Uint8Array, operation: string) {
    if (bytes.length > 256 * 1024) throw Error("Edit exceeds the scoped patch limit");
    bytes = Buffer.from(bytes);
    const revision = this.id(position);
    let expected = null,
      remove = 0;
    try {
      const { node } = await this.client.request({ kind: "stat", revision, path });
      if (node.kind !== "file") throw Error("Expected a file");
      expected = node.id;
      remove = node.size;
    } catch (error) {
      if (!(error instanceof TreeError && error.code === "missing")) throw error;
    }
    const receipt = await this.client.request({
      kind: "patch",
      operation,
      path,
      revision,
      expected,
      offset: 0,
      remove,
      hex: Buffer.from(bytes).toString("hex"),
      result: digest("blob", bytes),
    });
    return this.position(receipt.revision);
  }
}

type Options = {
  mode: "--unencrypted-dev";
  tree: WorkingTree;
  repository: Repository;
  state: string;
  binary: string;
  lifetime: "permanent" | "disposable";
  live?: true;
};
type Attachment = { replica: string; directory: string };

async function native<T>(config: Options, replica: string, request: object): Promise<T> {
  if (config.mode !== "--unencrypted-dev" || ![config.state, config.binary].every(isAbsolute))
    throw Error("Explicit local development paths required");
  const result = await invoke<T & { blocked?: boolean }>(
    config.binary,
    [config.mode, config.state, storeSpec(config.repository), config.tree.client.tree, replica],
    request,
    "Replica operation incomplete. Retain the checkout and retry.",
  );
  if (result?.blocked) throw new PublicationConflict("PandoFS operation blocked. Retain the checkout.");
  return result;
}

// One private state directory and one exclusive supervisor per attachment.
// Reopen with the saved identity. Never adopt a replacement by path.
export class PandoReplica implements WriterReplica {
  readonly live?: true;
  readonly binding: string;
  readonly attachment: Attachment;
  #config: Options;
  constructor(config: Options, attachment: Attachment) {
    if (config.live && config.lifetime !== "permanent")
      throw Error("Live supervision requires a permanent attachment");
    this.live = config.live;
    this.#config = { ...config, repository: structuredClone(config.repository) };
    this.attachment = Object.freeze({ ...attachment });
    this.binding = JSON.stringify([
      config.tree.client.tree,
      config.state,
      storeSpec(config.repository),
      config.lifetime,
      attachment.replica,
      ...(config.live ? ["live"] : []),
    ]);
  }
  static async attach(config: Options) {
    const attachment = await native<Attachment>(config, "", { action: "attach" });
    return new PandoReplica(config, attachment);
  }
  #call<T>(request: object) {
    return native<T>(this.#config, this.attachment.replica, request);
  }
  async revision(tree: string) {
    if (tree !== this.#config.tree.client.tree) throw new SpawnRefused("Different Working Tree");
    return this.#config.tree.head();
  }

  async ready(position: number) {
    const result = await this.#call<{ ready?: boolean }>({
      action: "ready",
      approved: this.#config.tree.id(position),
    });
    if (!result.ready) throw new SpawnRefused("Approved checkout unavailable");
  }

  async reserve(position: number, shared = false) {
    const approved = this.#config.tree.id(position);
    const live = shared && this.live;
    const result = await this.#call<ReservationProof | { stale: true }>({
      action: live ? "acquireLive" : "reserve",
      approved,
    });
    if ("stale" in result) throw new SpawnRefused("Replica advanced or contains local changes");
    if (live) result.live = true;
    return result;
  }
  async verify(proof: ReservationProof, position: number) {
    if (!this.live || !proof.live) throw new SpawnRefused("Live owner unavailable");
    const root = await this.#call<ReservationProof["root"]>({
      action: "verifyLive",
      writer: proof.writer,
      approved: this.#config.tree.id(position),
    });
    if (root.device !== proof.root.device || root.inode !== proof.root.inode)
      throw new SpawnRefused("Live directory replaced");
  }
  async refused(proof: ReservationProof) {
    if (proof.live) await this.checkpointWriter(proof, true, () => {});
    else await this.#call({ action: "capture", writer: proof.writer, final_capture: true });
  }

  async checkpointWriter(proof: ReservationProof, final: boolean, save: () => void, last = final) {
    const { writer } = proof;
    if (proof.live) {
      // Persist the exact pending operation before contacting the store.
      // Reconcile an interrupted publication before capturing later writes.
      const publish = async () => {
        const result = await this.#call<{ revision: RevisionId } | { conflict: true }>({
          action: "publishLive",
          writer,
          pending: proof.pending ?? null,
          stopped: !!proof.stopped,
        });
        if ("conflict" in result) throw new PublicationConflict("Live publication blocked");
        const position = await this.#config.tree.position(result.revision);
        if (!proof.sealed) {
          delete proof.pending;
          save();
        }
        return position;
      };
      if (proof.sealed) {
        const published = await publish();
        if (!last || proof.stopped) return published;
        // A sibling may have finished while this non-last exit was
        // recovering its receipt. The last remaining user must still
        // release the live writer and reconcile the final capture.
      } else if (proof.pending) await publish();
      const { pending } = await this.#call<Pick<ReservationProof, "pending">>({
        action: "captureLive",
        writer,
        stopped: last,
      });
      proof.pending = pending;
      proof.sealed = final;
      proof.stopped = last;
      save();
      return publish();
    }
    if (!proof.sealed) {
      const { pending } = await this.#call<Pick<ReservationProof, "pending">>({
        action: "capture",
        writer,
        final_capture: final,
      });
      // Reconciliation may join the whole queue using its latest snapshot.
      // Preserve the last operation across a lost publish acknowledgement.
      if (pending) proof.pending = pending;
      proof.sealed = final;
      save();
    }
    const result = await this.#call<{ revision: RevisionId } | { conflict: true }>({
      action: "publish",
      writer,
      pending: proof.pending ?? null,
      final_capture: final,
    });
    if ("conflict" in result) throw new PublicationConflict("Retain the replica for reconciliation");
    return this.#config.tree.position(result.revision);
  }

  async published(position: number) {
    if (this.#config.lifetime === "disposable") {
      await this.#call({ action: "detach", revision: this.#config.tree.id(position) });
    }
  }
}
