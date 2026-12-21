// The Compute object never holds the repository binding. Only a pinned
// selection and bounded pages can cross the Tree/Compute RPC boundary.
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { z } from "zod";
import { allowed } from "../../../pandofs/cloud/path.ts";
import { blockSize } from "../../../compute/engine/sprites/stream.ts";
import type { Base, File, Outcome } from "../checkout.ts";
import { fileBlocks, type OpenFile } from "../file-stream.ts";
import type { Delta } from "./delta.ts";

export const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const path = z.string().refine(allowed);
export const entry = z.strictObject({
  path,
  id: hash,
  size: z
    .int()
    .min(0)
    .max(256 << 20),
  executable: z.boolean(),
});
export type Entry = z.infer<typeof entry>;
export type Selection = { base: Base; staged?: { operation: string; token: string } };
export type Pending = { base: Base; operation: string; token: string };
export type Range = { path: string; id: string; offset: number; length: number };
export type Block = Entry & { offset: number; bytes: Uint8Array };
export type Reuse = Entry & { kind: "reuse"; sourcePath: string };
export type Change =
  | Reuse
  | { kind: "delete"; path: string }
  | ({ kind: "put" } & File)
  | ({ kind: "parts"; parts: string[] } & Entry)
  | { kind: "chmod"; path: string; executable: boolean }
  | { kind: "copy"; path: string; source: Selection & { path: string; id: string } };
export type Page = { base: Base; operation: string; previous: string | null; changes: Change[] };
export type Part = { base: Base; operation: string; path: string; index: number } & (
  { bytes: Uint8Array } | { sourcePath: string; id: string; size: number }
);

export interface Store {
  current(): Promise<Base>;
  attachmentDelta?(from: string, to: string): Promise<Delta | null>;
  manifest(
    input: Selection & { cursor?: string | null; limit?: number },
  ): Promise<{ files: Entry[]; next: string | null }>;
  readFiles(input: Selection & { requests: Range[] }): Promise<Block[]>;
  readPack?(input: { base: Base; requests: Range[] }): Promise<Block[]>;
  openFile?: OpenFile;
  stagePart(input: Part): Promise<{ part: string }>;
  stage(input: Page): Promise<{ token: string }>;
  commit(input: Pending): Promise<Outcome>;
  proof(input: Pending): Promise<Base | null>;
}

export function same(a: Base, b: Base) {
  return a.revision === b.revision && a.revisionId === b.revisionId;
}
export const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");
export const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

// A few small files in disjoint deep subtrees can exceed the repository's
// traversal budget. Count the root and each distinct parent in this page.
export class DirectoryPage {
  private parents = new Set([""]);
  private max: number;
  constructor(mode: "read" | "write") {
    this.max = mode === "read" ? 512 : 256;
  }
  accept(path: string) {
    const add: string[] = [];
    for (let i = path.lastIndexOf("/"); i > 0; i = path.lastIndexOf("/", i - 1)) {
      const parent = path.slice(0, i);
      if (this.parents.has(parent)) break;
      add.push(parent);
    }
    if (this.parents.size + add.length > this.max) return false;
    for (const parent of add) this.parents.add(parent);
    return true;
  }
}

// Canonical manifest used to compare the files on disk with a retained
// selection. PandoFS revision IDs remain authoritative for publication.
export class ManifestHash {
  private h = createHash("sha256");
  private last = "";
  files = 0;
  bytes = 0;
  add({ path, id, size, executable }: Entry) {
    if (compare(this.last, path) >= 0) throw Error("Unordered manifest");
    this.h.update(JSON.stringify([path, id, size, executable]) + "\n");
    this.files++;
    this.bytes += size;
    this.last = path;
  }
  digest() {
    return this.h.digest("hex");
  }
}

export async function manifest(
  store: Pick<Store, "manifest">,
  selection: Selection,
  use: (files: Entry[]) => Promise<void>,
) {
  const summary = new ManifestHash();
  let cursor: string | null = null;
  do {
    const page = await store.manifest({ ...selection, cursor, limit: 512 });
    if (page.files.length > 512 || (page.next !== null && (!page.files.length || cursor === page.next)))
      throw Error("Invalid manifest page");
    for (const file of page.files) summary.add(entry.parse(file));
    if (page.files.length) await use(page.files);
    cursor = page.next;
  } while (cursor !== null);
  return { digest: summary.digest(), files: summary.files, bytes: summary.bytes };
}

// A split file travels alone. RPC stream fragments can end anywhere, but
// the helper's durable prefix receipts are always on block boundaries.
async function streamBlocks(
  open: OpenFile,
  base: Base,
  file: Entry,
  accept: (blocks: Block[]) => Promise<void>,
  start: number,
) {
  const stream = await open({ revision: base.revisionId, path: file.path, offset: start });
  if (typeof stream === "number") throw Error("Replica download unavailable");
  if (
    !same(base, stream.base) ||
    stream.revision !== base.revisionId ||
    stream.path !== file.path ||
    stream.id !== file.id ||
    stream.size !== file.size ||
    stream.executable !== file.executable ||
    stream.offset !== start ||
    stream.length !== file.size - start
  ) {
    await stream.body.cancel().catch(() => {});
    throw Error("Wrong replica stream");
  }
  // With a prior prefix the helper verifies the combined digest on disk.
  const digest = start === 0 ? createHash("sha256") : null;
  let offset = start;
  for await (const bytes of fileBlocks(stream, blockSize)) {
    digest?.update(bytes);
    if (digest && offset + bytes.length === file.size && digest.digest("hex") !== file.id)
      throw Error("Wrong replica digest");
    await accept([{ ...file, offset, bytes }]);
    offset += bytes.length;
  }
}

// Stream verified ranges. Keep both the raw byte count and the number of
// objects bounded, including empty files. Never retain the whole checkout.
export async function readBlocks(
  store: Pick<Store, "readFiles" | "readPack" | "openFile">,
  selection: Selection,
  files: Entry[],
  accept: (blocks: Block[]) => Promise<void>,
  verifiedPrefix = 0,
) {
  if (
    verifiedPrefix &&
    (files.length !== 1 ||
      verifiedPrefix < 0 ||
      verifiedPrefix % blockSize ||
      verifiedPrefix >= files[0].size)
  )
    throw Error("Invalid resume offset");
  let requested: Array<{ file: Entry; offset: number; length: number }> = [];
  let directories = new DirectoryPage("read");
  let pageSize = 0;
  let pathBytes = 0;
  const packed = !selection.staged && !!store.readPack;
  let digest = createHash("sha256");
  async function flush() {
    if (!requested.length) return;
    const requests = requested.map(({ file, offset, length }) => ({
      path: file.path,
      id: file.id,
      offset,
      length,
    }));
    const blocks =
      packed && store.readPack
        ? await store.readPack({ base: selection.base, requests })
        : await store.readFiles({ ...selection, requests });
    if (blocks.length !== requested.length) throw Error("Truncated replica transfer");
    for (let i = 0; i < blocks.length; i++) {
      const { file, offset, length } = requested[i];
      const b = blocks[i];
      if (
        b.path !== file.path ||
        b.id !== file.id ||
        b.size !== file.size ||
        b.executable !== file.executable ||
        b.offset !== offset ||
        !(b.bytes instanceof Uint8Array) ||
        b.bytes.byteLength !== length
      )
        throw Error("Wrong replica range");
      // For a resumed file the helper checks every prefix block and the
      // full digest before replacement, then verifies the installed tree.
      if (!verifiedPrefix) digest.update(b.bytes);
      if (!verifiedPrefix && offset + length === file.size) {
        if (digest.digest("hex") !== file.id) throw Error("Wrong replica digest");
        digest = createHash("sha256");
      }
    }
    await accept(blocks);
    directories = new DirectoryPage("read");
    pageSize = 0;
    pathBytes = 0;
    requested = [];
  }
  for (const file of files) {
    if (store.openFile && !selection.staged && file.size > blockSize) {
      await flush();
      await streamBlocks(store.openFile, selection.base, file, accept, verifiedPrefix);
      continue;
    }
    let offset = verifiedPrefix;
    do {
      const length = Math.min(blockSize, file.size - offset);
      const size = Buffer.byteLength(file.path);
      if (
        requested.length === (packed ? 512 : 64) ||
        pageSize + length > blockSize ||
        (packed && pathBytes + size > 128 << 10) ||
        !directories.accept(file.path)
      ) {
        await flush();
        if (!directories.accept(file.path)) throw Error("Invalid replica path");
      }
      requested.push({ file, offset, length });
      pageSize += length;
      pathBytes += size;
      offset += length;
    } while (offset < file.size);
  }
  await flush();
}

export async function publish(store: Pick<Store, "commit" | "proof">, pending: Pending) {
  const outcome = await store.commit(pending);
  if (outcome.kind === "published") {
    const verified = await store.proof(pending);
    if (!verified || !same(verified, outcome.head)) throw Error("Unconfirmed publication");
  }
  return outcome;
}
