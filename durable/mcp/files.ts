// One file request names exactly one admitted Working Tree. No caller,
// repository, path prefix or device credential comes from a tool argument.
import { z } from "zod";
import type { ComputeGrant } from "../../protocol/thread/v2.ts";

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const base = z
  .strictObject({ revision: z.int().positive(), revisionId: hex })
  .describe("Copy the complete head from weave_tree or a successful save. Keep it fixed while paging.");
const path = z.string().min(1).max(512).describe("Path relative to the selected Working Tree.");
const cursor = z.string().min(1).max(4096).optional();
const key = z
  .string()
  .regex(/^[a-zA-Z0-9_.-]{1,128}$/)
  .describe("New operation ID per save. Retry exactly after a lost response.");
const offset = z
  .int()
  .nonnegative()
  .max(256 << 20);
const change = { base, key, path };
export const chunkSize = 8 << 10;
export const fileInputs = {
  tree: z.strictObject({
    key: key.optional().describe("With edit permission, inspect this connection's write progress."),
    revision: z
      .int()
      .positive()
      .optional()
      .describe("With read permission, resolve a command's info.published to its exact historical base."),
  }),
  list: z.strictObject({ base, path: path.optional(), cursor }),
  read: z.strictObject({
    base,
    path,
    offset: offset.optional(),
    length: z.int().positive().max(chunkSize).optional(),
    encoding: z.enum(["text", "base64"]).optional(),
  }),
  search: z.strictObject({
    base,
    query: z.string().min(1).max(256),
    directory: path.optional(),
    cursor,
  }),
  write: z.strictObject({
    ...change,
    data: z.string().max(16384).describe("UTF-8 text or standard base64. Up to 8192 decoded bytes."),
    encoding: z.enum(["text", "base64"]).optional(),
    createOnly: z.boolean().optional(),
    executable: z.boolean().optional(),
    upload: z
      .strictObject({
        offset,
        size: z
          .int()
          .positive()
          .max(256 << 20),
        sha256: hex,
      })
      .optional()
      .describe(
        "For large files, send consecutive 8192-byte chunks (last may be shorter) with the same key, base, options, total byte size and SHA-256. Use base64 for arbitrary bytes.",
      ),
  }),
  edit: z.strictObject({
    ...change,
    oldText: z.string().min(1).max(chunkSize),
    newText: z.string().max(chunkSize),
  }),
  rename: z.strictObject({ ...change, to: path }),
  remove: z.strictObject(change),
};
const action = z.discriminatedUnion("kind", [
  fileInputs.tree.extend({ kind: z.literal("tree") }),
  fileInputs.list.extend({ kind: z.literal("list") }),
  fileInputs.read.extend({ kind: z.literal("read") }),
  fileInputs.search.extend({ kind: z.literal("search") }),
  fileInputs.write.extend({ kind: z.literal("write") }),
  fileInputs.edit.extend({ kind: z.literal("edit") }),
  fileInputs.rename.extend({ kind: z.literal("rename") }),
  fileInputs.remove.extend({ kind: z.literal("remove") }),
]);
export type FileAction = z.infer<typeof action>;
export type FileIdentity = Pick<ComputeGrant, "id" | "version" | "tree"> & { projectName?: string };
export type Files = (action: FileAction, project?: string) => Promise<Record<string, unknown>>;
export type FileMutation = Extract<FileAction, { kind: "write" | "edit" | "rename" | "remove" }>;
export function mutation(a: FileAction): a is FileMutation {
  return a.kind === "edit" || a.kind === "write" || a.kind === "rename" || a.kind === "remove";
}
export function fileAccess(g: ComputeGrant) {
  const { permissions, treeAccess } = g.policy;
  return {
    read: treeAccess !== "none" && permissions.includes("readFiles"),
    edit: treeAccess === "write" && permissions.includes("editFiles"),
  };
}

// Check independently of tool discovery. Never allow a directory route or
// a Process capability to widen a grant, even after a reconnect or narrowing.
export function permitted(g: ComputeGrant, a: FileAction) {
  const { read, edit } = fileAccess(g);
  if (a.kind === "tree")
    return (read || edit) && (a.key === undefined || edit) && (a.revision === undefined || read);
  return mutation(a) ? edit && (a.kind !== "edit" || read) : read;
}
export function parseFile(raw: unknown): FileAction {
  return action.parse(raw);
}
