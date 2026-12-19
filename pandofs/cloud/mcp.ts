import { TreeClient, TreeError } from "@pandofs/contracts/sdk";
import { WorkingTree } from "../working-tree.ts";
import type { PrivateBase, PrivateRepository } from "@pandofs/contracts/private";
import type { ComputeGrant } from "../../protocol/thread/v2.ts";
import type { Database } from "../../durable/compute/database.ts";
import { chunkSize, fileAccess, type FileAction, type FileMutation } from "../../durable/mcp/files.ts";
import { list, read, search } from "./mcp-query.ts";
import { receipt, save } from "./mcp-save.ts";

// A Process can publish successfully while a later save advances the
// head. Resolve its own numeric position through the same history index
// as Pi. Bound the work of rebuilding a cold index on long histories.
async function select(
  repo: PrivateRepository,
  db: Database,
  tree: string,
  head: PrivateBase,
  revision?: number,
) {
  if (revision === undefined || revision === head.revision) return { base: head };
  if (revision > head.revision) throw new TreeError("missing");
  const history = new WorkingTree(new TreeClient(tree, repo.request), db);
  let after = Number(db.prepare("SELECT max(position) AS n FROM pando_revisions WHERE tree=?").get(tree)!.n);
  for (let i = 0; i < 4 && after < revision; i++) {
    const { revisions } = await history.changes(after);
    if (!revisions.length) throw Error("Incomplete history");
    after = revisions.at(-1)!.position;
  }
  if (after < revision) return { base: null, indexing: true, through: after };
  const base = { revision, revisionId: history.id(revision) };
  // The index accelerates lookup. PandoFS still verifies the binding.
  await repo.manifest({ base, limit: 1 });
  return { base };
}

export function publishing(a: FileMutation) {
  return a.kind !== "write" || !a.upload || a.upload.offset + chunkSize >= a.upload.size;
}
export async function serveFiles(
  repo: PrivateRepository,
  db: Database,
  g: ComputeGrant,
  a: FileAction,
  check: () => Promise<void>,
  publications?: unknown,
): Promise<Record<string, unknown>> {
  try {
    switch (a.kind) {
      case "tree": {
        const head = await repo.head();
        return {
          kind: "tree",
          project: g.project,
          name: g.projectName,
          tree: g.tree,
          head,
          ...(await select(repo, db, g.tree, head, a.revision)),
          permissions: fileAccess(g),
          publications,
          ...(a.key ? { write: await receipt(repo, db, g, a.key) } : {}),
        };
      }
      case "read":
        return await read(repo, g.tree, a);
      case "list":
        return await list(repo, a);
      case "search":
        return await search(repo, g.tree, a);
      default:
        return await save(repo, db, g, a, check);
    }
  } catch (e) {
    const code =
      e instanceof TreeError &&
      ["conflict", "forbidden", "missing", "limit", "invalid", "range", "not_directory", "not_file"].includes(
        e.code,
      )
        ? e.code
        : "unavailable";
    return {
      kind: "refused",
      code,
      ...(code === "conflict"
        ? { message: "Check the current head, request key and preconditions. No automatic rebase." }
        : {}),
      ...(code === "unavailable"
        ? { message: "For writes check weave_tree with the original key. Retry only identical arguments." }
        : {}),
    };
  }
}
