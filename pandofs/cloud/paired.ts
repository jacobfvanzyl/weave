// Share the scoped SDK with the native file tools, keeping directory actions
// independent of Threads, Computers and any individual replica.
import { Buffer } from "node:buffer";
import {
  digest,
  TreeError,
  type RevisionId,
  type TreeClient,
  type TreeResults,
} from "@pandofs/contracts/sdk";
import type { TreeAction, TreeEntry, TreeRefusal, TreeResult } from "../../protocol/thread/v2.ts";
import { allowed } from "./path.ts";

const pageSize = 128;
const chunk = 256 * 1024;
const refused = (reason: TreeRefusal): TreeResult => ({ kind: "refused", reason });
const reason = (e: unknown): TreeRefusal => {
  if (e instanceof TreeError) {
    switch (e.code) {
      case "conflict":
      case "missing":
      case "limit":
      case "forbidden":
      case "invalid":
        return e.code;
      case "range":
      case "not_directory":
      case "not_file":
        return "invalid";
    }
  }
  return "unavailable";
};

type Browse = (input: {
  revision: RevisionId;
  path: string;
  offset: number;
  limit: number;
}) => Promise<{ items: TreeResults["browse"]["items"]; more: boolean }>;

export async function pairedFiles(
  client: TreeClient,
  action: TreeAction,
  pageAt?: Browse,
): Promise<TreeResult> {
  const path = action.path ?? "";
  if ((path || action.kind !== "list") && !allowed(path)) return refused("forbidden");
  try {
    if (action.kind === "list" || action.kind === "read") {
      const revision = action.revision
        ? (action.revision as RevisionId)
        : (await client.request({ kind: "head" })).revision;
      const offset = action.offset ?? 0;
      if (action.kind === "list") {
        const browse: Browse =
          pageAt ??
          (async () => {
            const { items } = await client.request({ kind: "browse", revision, path });
            if (offset > items.length) throw new TreeError("range");
            return { items: items.slice(offset, offset + pageSize), more: offset + pageSize < items.length };
          });
        const page = await browse({ revision, path, offset, limit: pageSize });
        if (page.items.length > pageSize || (page.more && !page.items.length)) return refused("unavailable");
        const items = page.items.map((node): TreeEntry => {
          const prefix = path ? path + "/" : "";
          if (
            !allowed(node.path) ||
            !node.path.startsWith(prefix) ||
            node.path.slice(prefix.length).includes("/")
          )
            throw new TreeError("forbidden");
          if (node.kind === "file")
            return { kind: "file", path: node.path, size: node.size, executable: node.executable };
          if (node.kind !== "directory") throw new TreeError("forbidden");
          return { kind: "directory", path: node.path };
        });
        const end = offset + items.length;
        return { kind: "list", revision, path, items, next: page.more ? end : null };
      }
      const { node } = await client.request({ kind: "stat", revision, path });
      if (node.kind !== "file" || offset > node.size) return refused("invalid");
      const length = Math.min(chunk, node.size - offset);
      const end = offset + length;
      const part = await client.request({ kind: "read", revision, path, offset, length });
      if (part.id !== node.id || part.size !== node.size) return refused("unavailable");
      return {
        kind: "read",
        revision,
        path,
        size: node.size,
        executable: node.executable,
        offset,
        data: Buffer.from(part.hex, "hex").toString("base64"),
        next: end < node.size ? end : null,
      };
    }

    const revision = action.expected as RevisionId;
    const operation = "device-" + action.key;
    const base = { revision, path, operation };
    if (action.kind === "rename" && !allowed(action.to)) return refused("forbidden");
    const existing = await client.request({ kind: "stat", revision, path }).catch((e) => {
      if (e instanceof TreeError && e.code === "missing" && action.kind === "write") return null;
      throw e;
    });
    const node = existing?.node;
    if (node && node.kind !== "file") return refused("invalid");
    const saved = (revision: string): TreeResult => ({
      kind: "saved",
      path: action.kind === "rename" ? action.to : path,
      revision,
      key: action.key,
    });
    if (action.kind === "write") {
      if (node && action.createOnly) return refused("conflict");
      const bytes = Buffer.from(action.data, "base64");
      if (bytes.length > chunk) return refused("limit");
      if (bytes.toString("base64") !== action.data) return refused("invalid");
      const response = await client.request({
        kind: "patch",
        ...base,
        expected: node?.id ?? null,
        offset: 0,
        remove: node?.size ?? 0,
        hex: bytes.toString("hex"),
        result: digest("blob", bytes),
      });
      return saved(response.revision);
    }
    const response =
      action.kind === "rename"
        ? await client.request({ kind: "rename", ...base, to: action.to })
        : await client.request({ kind: "delete", ...base });
    return saved(response.revision);
  } catch (e) {
    return refused(reason(e));
  }
}
