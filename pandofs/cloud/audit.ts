// Operator-only entry point. Run the pinned verifier on the trusted owner
// machine so each bounded archive read gets a fresh Worker request budget.
// This uses the same private bucket as recovery. Nothing is saved to disk.
import { privateRepository, type PrivateBucket } from "@pandofs/contracts/private";
import { marker } from "../../durable/cloud/archive.ts";
import { chunks, pages, treeStatus, type ArchiveCall, type Item } from "../../durable/scripts/tree-backup.ts";
import { allowed } from "./path.ts";

export async function verify(call: ArchiveCall) {
  const before = treeStatus.parse(await call("tree/status"));
  const index = new Map<string, Item>();
  for await (const entries of pages(call)) {
    for (const entry of entries) {
      if (index.has(entry.key)) throw Error("Duplicate archive entry");
      index.set(entry.key, entry);
    }
  }
  if (!index.has(marker)) throw Error("Missing archive marker");
  const bucket: PrivateBucket = {
    async get(key) {
      const item = index.get(key);
      if (!item) return null;
      const source = chunks(item, call);
      return {
        size: item.size,
        etag: item.etag,
        body: {
          getReader: () => ({
            async read() {
              const part = await source.next();
              return part.done ? { done: true } : { done: false, value: part.value };
            },
            async cancel() {
              await source.return();
            },
          }),
        },
      };
    },
    async put() {
      throw Error("Read-only audit");
    },
    async list() {
      throw Error("Missing archive marker");
    },
  };
  const repo = privateRepository({
    bucket,
    tree: before.tree,
    allowPath: allowed,
    stagingScope: before.tree === "working" ? "personal-working-v1" : "project-v1-" + before.tree,
  });
  const verified = await repo.verify();
  const after = treeStatus.parse(await call("tree/status"));
  for (const state of [before, after]) {
    if (
      state.tree !== before.tree ||
      state.revision !== verified.revision ||
      state.revisionId !== verified.revisionId
    )
      throw Error("Changed during verification");
  }
  return after;
}
