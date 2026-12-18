// Pi's scoped data plane. No repository, native helper, mount or Computer.
import { repository, review, type ReviewGrant } from "./review.ts";
import { privatePath } from "./paths.ts";
import { createTwoFilesPatch } from "diff";
import { digest, TreeError } from "@pandofs/contracts/sdk";
import { fileRead, relativePath } from "../durable/native/file-policy.ts";
import type { Operation, Receipt, Services, Target } from "../durable/native/types.ts";
import type { WorkingTree } from "./working-tree.ts";

// The owner resolves this on every use. id identifies an immutable grant,
// never a bearer token. The scoped service remains the final authority.
export type FileGrant = ReviewGrant & { id: string; writable: boolean };
type Lookup = (tree: string) => FileGrant | undefined;
const maximum = 32768;
const windowSize = 24;
const failed = (text: string): Receipt => ({ state: "failed", text });
const ok = (revision: number, text: string): Receipt =>
  Buffer.byteLength(text) > maximum + 512
    ? failed("Result too large. Narrow the query or use a byte range.")
    : { state: "succeeded", revision, text: "Revision " + revision + "\n" + text };
class Invalid extends Error {}
function text(bytes: Buffer, stream = false) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream });
  } catch {
    throw new Invalid("Expected UTF-8 text. Check byte boundaries.");
  }
}
function number(value: unknown, min: number, max: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new Invalid("Invalid range or revision");
  return value;
}
function string(value: unknown) {
  if (typeof value !== "string" || !value.isWellFormed()) throw new Invalid("Expected valid text");
  return value;
}
function pathAt(directory: string, value: unknown) {
  if (!relativePath(directory) || !relativePath(value)) throw new Invalid("Invalid relative path");
  return [directory, value].filter((p) => p && p !== ".").join("/");
}
async function inspect(files: WorkingTree, at: number, path: string) {
  try {
    return (await files.client.request({ kind: "stat", path, revision: files.id(at) })).node;
  } catch (error) {
    if (error instanceof TreeError && error.code === "missing") return null;
    throw error;
  }
}

// Check only this path. A prefix grant must not reveal changes elsewhere.
async function history(files: WorkingTree, path: string, end: number, firstOnly: boolean) {
  let current = await inspect(files, end, path);
  const changes = [];
  let at = end;
  for (; at > 0 && at > end - windowSize; at--) {
    const prior = at === 1 ? null : await inspect(files, at - 1, path);
    if (JSON.stringify(current) !== JSON.stringify(prior)) {
      changes.push({
        revision: at,
        kind: current === null ? "deleted" : prior === null ? "created" : "changed",
      });
      if (firstOnly) break;
    }
    current = prior;
  }
  return { changes, earlier: at || null };
}

async function diff(files: WorkingTree, path: string, head: number, from: unknown) {
  let before: number,
    after = head;
  if (from === undefined) {
    const { changes, earlier } = await history(files, path, head, true);
    if (!changes.length)
      return ok(head, earlier ? "No recent changes. Pass an explicit earlier revision." : "No changes.");
    after = changes[0]!.revision;
    before = after - 1;
  } else before = number(from, 1, head);
  async function contents(at: number) {
    const node = at ? await inspect(files, at, path) : null;
    if (!node) return "";
    if (node.kind !== "file" || node.size > 256 * 1024)
      throw new Invalid("Diff requires files up to 256 KiB.");
    return text(await files.read(at, path));
  }
  const patch = createTwoFilesPatch(
    "before",
    "after",
    await contents(before),
    await contents(after),
    String(before),
    String(after),
    { context: 3, maxEditLength: 2048, timeout: 250 },
  );
  return patch === undefined ? failed("Diff exceeds comparison limit.") : ok(head, patch);
}

async function read(files: WorkingTree, c: Operation, path: string): Promise<Receipt> {
  const { args, name, target } = c;
  const head = target.revision!;
  const at = number(args.revision ?? head, 1, head);
  const revision = files.id(at);
  switch (name) {
    case "weave_checkpoint":
      return ok(head, "Immutable checkpoint. Use this revision for reads or file restoration.");
    case "weave_history":
      return ok(at, JSON.stringify(await history(files, path, at, false)));
    case "weave_diff":
      return diff(files, path, at, args.from);
    case "weave_stat":
      return ok(at, JSON.stringify((await files.client.request({ kind: "stat", path, revision })).node));
    case "weave_read": {
      const { node } = await files.client.request({ kind: "stat", path, revision });
      if (node.kind !== "file") return failed("Expected a regular file.");
      const offset = number(args.offset ?? 0, 0, node.size);
      const length = Math.min(number(args.length ?? maximum, 1, maximum), node.size - offset);
      const page = await files.client.request({ kind: "read", path, revision, offset, length });
      if (page.id !== node.id || page.size !== node.size) throw new Invalid("File identity changed");
      const bytes = Buffer.from(page.hex, "hex");
      // A page boundary can split a UTF-8 code point. Leave its bytes for
      // the next page, while still rejecting invalid text and bad offsets.
      const end = offset + length;
      const value = text(bytes, end < node.size);
      if (length && !value) return failed("Increase the byte range to include a complete character.");
      return ok(
        at,
        "Bytes " + offset + ".." + (offset + Buffer.byteLength(value)) + " of " + node.size + "\n" + value,
      );
    }
    case "weave_list":
    case "weave_search":
    case "weave_glob": {
      const base = { revision, path };
      const { items } = await files.client.request(
        name === "weave_search"
          ? { ...base, kind: "search", query: string(args.query) }
          : name === "weave_glob"
            ? { ...base, kind: "glob", pattern: string(args.pattern) }
            : { ...base, kind: "browse" },
      );
      const prefix = pathAt(target.directory ?? "", "");
      const results = items.map((item) => {
        if (!relativePath(item.path) || (prefix && !item.path.startsWith(prefix + "/")))
          throw new Invalid("Unexpected result path");
        return {
          path: prefix ? item.path.slice(prefix.length + 1) : item.path,
          ...("offset" in item ? { offset: item.offset } : { kind: item.kind }),
        };
      });
      return ok(at, JSON.stringify(results));
    }
    default:
      return failed("Unknown read");
  }
}

async function mutation(
  files: WorkingTree,
  c: Operation,
  path: string,
  allowed: () => boolean,
): Promise<Receipt> {
  const at = c.target.revision!;
  const revision = files.id(at);
  const operation = "pi-" + digest("blob", Buffer.from(c.key));
  const { args } = c;
  if (!path || !args.path || args.path === ".") return failed("Select a file inside the directory.");
  const base = { operation, revision, path };
  let request;
  switch (c.name) {
    case "weave_delete":
      request = { ...base, kind: "delete" as const };
      break;
    case "weave_rename": {
      if (!args.to || args.to === ".") return failed("Expected a destination.");
      request = { ...base, kind: "rename" as const, to: pathAt(c.target.directory ?? "", args.to) };
      break;
    }
    case "weave_edit":
    case "weave_patch":
    case "weave_restore": {
      const node = await inspect(files, at, path);
      if (node && node.kind !== "file") return failed("Expected a regular file.");
      const insert =
        c.name === "weave_restore"
          ? await files.read(number(args.revision, 1, at), path)
          : Buffer.from(string(args.text));
      if (insert.length > 256 * 1024) return failed("Replacement exceeds 256 KiB.");
      let offset = 0,
        remove = node?.size ?? 0;
      let result = insert;
      if (c.name === "weave_patch") {
        const old = Buffer.from(string(args.oldText));
        if (!old.length || !node) return failed("Select existing, nonempty text.");
        const bytes = await files.read(at, path);
        offset = bytes.indexOf(old);
        if (offset < 0 || bytes.indexOf(old, offset + 1) !== -1) return failed("Expected exactly one match.");
        remove = old.length;
        result = Buffer.concat([bytes.subarray(0, offset), insert, bytes.subarray(offset + remove)]);
      }
      request = {
        ...base,
        kind: "patch" as const,
        expected: node?.id ?? null,
        offset,
        remove,
        hex: insert.toString("hex"),
        result: digest("blob", result),
      };
      break;
    }
    default:
      return failed("Unsupported mutation");
  }
  if (!allowed()) return c.started ? { state: "unknown" } : failed("Original grant unavailable");
  let committed;
  try {
    committed = await files.client.request(request);
  } catch (error) {
    if (error instanceof TreeError && error.status && error.status < 500) {
      // Grant expiry can also happen after commit and before delivery.
      if (error.status === 403) return { state: "unknown" };
      throw error;
    }
    // Only this exact idempotent intent may be retried. A second
    // inconclusive response stops the turn rather than suggesting a retry.
    if (c.started) return { state: "unknown" };
    return { state: "retry" };
  }
  try {
    return ok(await files.position(committed.revision), "Applied " + c.name);
  } catch {
    return c.started ? { state: "unknown" } : { state: "retry" };
  }
}

export function nativeFiles(lookup: Lookup): Services["files"] {
  function access(t: Target, write = false) {
    const grant = t.tree ? lookup(t.tree) : undefined;
    if (grant && grant.id === t.grant && grant.files.client.tree === t.tree && (!write || grant.writable))
      return grant.files;
  }
  async function execute(c: Operation): Promise<Receipt> {
    const write = !fileRead(c.name);
    const t = c.target;
    const unavailable: Receipt =
      write && c.started ? { state: "unknown" } : failed("Original grant unavailable");
    const files = access(t, write);
    if (!files || !t.revisionId || !t.revision) return unavailable;
    if (write && (c.answer?.kind !== "decision" || !c.answer.allow || c.requestId !== c.callId))
      return failed("Approval required");
    try {
      if (files.id(t.revision) !== t.revisionId) return unavailable;
      if (write && c.args.expectedRevision !== undefined && c.args.expectedRevision !== t.revision)
        return failed("Stale Working Tree revision");
      const path = pathAt(t.directory ?? "", c.args.path ?? "");
      if (
        privatePath(path) ||
        (c.name === "weave_rename" && privatePath(pathAt(t.directory ?? "", c.args.to)))
      ) {
        return write && c.started ? { state: "unknown" } : failed("This path is reserved for local files.");
      }
      const reply = write
        ? await mutation(files, c, path, () => !!access(t, true))
        : await read(files, c, path);
      if (!write && !access(t)) return failed("Original grant unavailable");
      // An edit receipt must never depend on the ability to build its
      // optional comparison, especially when reconciling a lost reply.
      if (write && reply.state === "succeeded" && reply.revision && access(t) && c.name !== "weave_rename") {
        try {
          const old = await inspect(files, t.revision, path);
          const next = await inspect(files, reply.revision, path);
          if (
            (!old || old.kind === "file") &&
            (!next || next.kind === "file") &&
            (old?.size ?? 0) + (next?.size ?? 0) <= 160000
          ) {
            const before = old ? text(await files.read(t.revision, path)) : "";
            const after = next ? text(await files.read(reply.revision, path)) : "";
            if (access(t) && !before.includes("\0") && !after.includes("\0"))
              reply.edit = { path: string(c.args.path), before, after };
          }
        } catch {
          /* Preserve the verified operation outcome. */
        }
      }
      return reply;
    } catch (error) {
      if (write && c.started) return { state: "unknown" };
      if (error instanceof Invalid) return failed(error.message);
      if (
        error instanceof TreeError &&
        [
          "missing",
          "conflict",
          "forbidden",
          "limit",
          "range",
          "not_file",
          "not_directory",
          "rejected",
          "invalid",
        ].includes(error.code)
      )
        return failed("Working Tree " + error.code);
      return failed("Working Tree operation unavailable");
    }
  }
  return {
    resolve({ tree, home, directory = "", name }) {
      const grant = tree ? lookup(tree) : undefined;
      if (
        !grant?.id ||
        !relativePath(directory) ||
        grant.files.client.tree !== tree ||
        (!fileRead(name) && !grant.writable)
      )
        return null;
      return { home, tree, directory, grant: grant.id };
    },
    repository(t) {
      if (!t.tree || !access(t)) return;
      const grant = lookup(t.tree);
      if (grant?.id === t.grant && grant) return repository(grant, t.directory ?? "");
    },
    async review(t, source, path) {
      const files = access(t);
      const grant = t.tree ? lookup(t.tree) : undefined;
      if (!files || !grant || grant.id !== t.grant || !t.revision || files.id(t.revision) !== t.revisionId)
        throw Error("Grant unavailable");
      const result = await review(grant, t.directory ?? "", t.revision, source, path);
      if (!access(t)) throw Error("Grant revoked");
      return result;
    },
    async directory(t, name, hidden) {
      const tree = access(t);
      const path = pathAt(t.directory ?? "", name);
      if (!tree || !t.revision || tree.id(t.revision) !== t.revisionId || privatePath(path))
        throw Error("Directory unavailable");
      const { items } = await tree.client.request({ kind: "browse", revision: tree.id(t.revision), path });
      const result = { directories: [] as string[], files: [] as string[], truncated: false };
      const prefix = path ? path + "/" : "";
      let bytes = 0;
      for (const item of items) {
        const leaf = item.path.slice(prefix.length);
        if (
          !item.path.startsWith(prefix) ||
          !relativePath(leaf) ||
          leaf.includes("/") ||
          privatePath(item.path) ||
          item.kind === "link" ||
          (!hidden && leaf.startsWith("."))
        )
          continue;
        if ((bytes += Buffer.byteLength(leaf) + 4) > 64000) {
          result.truncated = true;
          break;
        }
        (item.kind === "directory" ? result.directories : result.files).push(leaf);
      }
      if (!access(t)) throw Error("Grant revoked");
      return result;
    },
    async resource(t, name, offset, length) {
      const files = access(t);
      if (!files || !t.revision || files.id(t.revision) !== t.revisionId) throw Error("Grant unavailable");
      const path = pathAt(t.directory ?? "", name);
      if (
        privatePath(path) ||
        ![offset, length].every((n) => Number.isSafeInteger(n) && n >= 0) ||
        length > 1024 * 1024
      )
        throw Error("Invalid read");
      const revision = files.id(t.revision);
      const node = await inspect(files, t.revision, path);
      if (!node || node.kind !== "file" || offset > node.size) throw Error("Expected a regular file");
      const bytes = new Uint8Array(Math.min(node.size - offset, length));
      for (let n = 0; n < bytes.length; n += 256 * 1024) {
        const size = Math.min(bytes.length - n, 256 * 1024);
        const part = await files.client.request({
          kind: "read",
          path,
          revision,
          offset: offset + n,
          length: size,
        });
        if (part.id !== node.id || part.size !== node.size || part.hex.length !== size * 2 || !access(t))
          throw Error("Changed file");
        bytes.set(Buffer.from(part.hex, "hex"), n);
      }
      if (!access(t) || (bytes.length === node.size && digest("blob", Buffer.from(bytes)) !== node.id))
        throw Error("File unavailable");
      return { size: node.size, bytes };
    },
    async pin(target) {
      const files = access(target);
      if (!files) throw Error("Missing grant");
      const revision = await files.head();
      if (!access(target)) throw Error("Grant revoked");
      return { revision, revisionId: files.id(revision) };
    },
    describe(c) {
      const { tree, directory, revision } = c.target;
      const preview = (value: unknown) =>
        typeof value === "string" && value.length > 512
          ? value.slice(0, 512) + "… (" + value.length + " characters)"
          : value;
      return (
        c.name +
        " on " +
        JSON.stringify({
          tree,
          directory,
          revision,
          path: c.args.path,
          to: c.args.to,
          restoreFrom: c.name === "weave_restore" ? c.args.revision : undefined,
          oldText: preview(c.args.oldText),
          text: preview(c.args.text),
        })
      );
    },
    authorized: (c) => !!access(c.target, !fileRead(c.name)),
    start: execute,
    reconcile: execute,
  };
}
