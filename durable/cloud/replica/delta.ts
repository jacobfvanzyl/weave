// Compare two immutable roots inside the scoped Tree, where PandoFS can
// skip equal subtrees by ID. Only the changed paths cross the RPC boundary.
import { Buffer } from "node:buffer";
import { compare, type Entry } from "./store.ts";

export type Delta = {
  from: string;
  to: string;
  root: string;
  remove: string[];
  files: Entry[];
};

type Node =
  | ({ kind: "file" } & Entry)
  | { kind: "directory"; path: string; id: string }
  | { kind: "link"; path: string; target: string };
type Browse = (revision: string, path: string, offset: number) => Promise<{ items: Node[]; more: boolean }>;
type Directory = { path: string; before: boolean; after: boolean };

// Small overlays fit in a single helper frame. Bound work as well as
// metadata. A wide or fragmented rewrite uses the paginated manifest.
const full = Symbol("use full manifest");
export async function attachmentDelta(from: string, to: string, root: string, browse: Browse) {
  const files: Entry[] = [];
  const remove: string[] = [];
  const directories: Directory[] = [{ path: "", before: true, after: true }];
  let budget = 128;
  let pathBytes = 0;
  function changed(path: string) {
    pathBytes += Buffer.byteLength(path);
    if (pathBytes > 192 << 10 || files.length + remove.length >= 1024) throw full;
  }

  async function* siblings(revision: string | null, path: string) {
    if (revision === null) return;
    let offset = 0;
    let previous = "";
    for (;;) {
      if (--budget < 0) throw full;
      const { items, more } = await browse(revision, path, offset);
      if (items.length > 512 || (more && !items.length)) throw Error("Invalid attachment page");
      for (const item of items) {
        if (item.kind === "link" || compare(previous, item.path) >= 0)
          throw Error("Invalid attachment entry");
        previous = item.path;
        yield item;
      }
      if (!more) return;
      offset += items.length;
    }
  }

  try {
    for (const { path, before, after } of directories) {
      const left = siblings(before ? from : null, path);
      const right = siblings(after ? to : null, path);
      let a = (await left.next()).value;
      let b = (await right.next()).value;
      while (a || b) {
        const order = a && b ? compare(a.path, b.path) : a ? -1 : 1;
        const old = order > 0 ? undefined : a;
        const next = order < 0 ? undefined : b;
        const folder = old?.kind === "directory" || next?.kind === "directory";
        if (folder && !(old?.kind === "directory" && next?.kind === "directory" && old.id === next.id)) {
          if (directories.length > 128) throw full;
          directories.push({
            path: (old || next)!.path,
            before: old?.kind === "directory",
            after: next?.kind === "directory",
          });
        }
        if (old?.kind === "file" && next?.kind !== "file") {
          changed(old.path);
          remove.push(old.path);
        }
        if (
          next?.kind === "file" &&
          (old?.kind !== "file" ||
            old.id !== next.id ||
            old.size !== next.size ||
            old.executable !== next.executable)
        ) {
          changed(next.path);
          const { path, id, size, executable } = next;
          files.push({ path, id, size, executable });
        }
        if (old) a = (await left.next()).value;
        if (next) b = (await right.next()).value;
      }
    }
    return { from, to, root, remove, files };
  } catch (error) {
    if (error === full) return null;
    throw error;
  }
}
