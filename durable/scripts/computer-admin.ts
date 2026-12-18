// Owner operations never expose credentials in output or Process metadata.
import { createHash } from "node:crypto";
import {
  constants,
  closeSync,
  openSync,
  mkdirSync,
  lstatSync,
  writeFileSync,
  readFileSync,
  fstatSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { z } from "zod";
import { treeStatus } from "./tree-backup.ts";
import { allocate, renew, personal, owned, childId, revokeChild, type Receipt } from "./fly-admin.ts";
import { grantId, type Assignment } from "../compute/sprites/assigned.ts";
import { stopped as pending, kept } from "../cloud/stopped.ts";
import { parse, validateCopy } from "../cloud/transfer.ts";

const tokenId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const identity = z.object({
  id: tokenId,
  name: z.string().regex(/^weave-[a-f0-9-]{36}$/),
  organization: tokenId,
});
const base = { invoiceCap: z.literal(false), reservedCents: z.int().nonnegative() };
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.union([
  z.strictObject({ ...base, state: z.literal("empty") }),
  z.strictObject({
    ...base,
    ...identity.shape,
    state: z.enum(["ready", "active", "pending", "retired", "closing"]),
    expires: z.int(),
    startBy: z.int(),
    limitCents: z.int().positive(),
    reusable: z.literal(true).optional(),
    grantId: fingerprint.optional(),
    pending: pending.optional(),
    captureTicket: z.uuid().optional(),
    cleanupTicket: z.uuid().optional(),
  }),
]);
const receipt = identity.extend({
  label: z.string().regex(/^owner-[a-f0-9-]{36}$/),
  child: childId,
  grantId: fingerprint.optional(),
});
const rescue = pending.extend({ data: z.string().max(2097152) });

function write(path: string, data: Uint8Array | string, mode = 0o600) {
  const fd = openSync(
    path,
    constants.O_NOFOLLOW | constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY,
    mode,
  );
  try {
    writeFileSync(fd, data, { flush: true });
  } finally {
    closeSync(fd);
  }
}

function records(root: string) {
  const folder = join(root, "computers");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const stat = lstatSync(folder);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || stat.mode & 0o077)
    throw Error("Private directory required");
  return {
    save(r: Receipt) {
      // Independent exclusive records preserve every preceding step even
      // after a crash between creation, scope issuance and handoff.
      const suffix = r.grantId
        ? "grant-" + fingerprint.parse(r.grantId)
        : r.child
          ? "child"
          : r.id
            ? "id"
            : "intent";
      write(join(folder, r.name + "." + suffix + ".json"), JSON.stringify(r) + "\n");
    },
    get(name: string, grant?: string) {
      const suffix = grant ? "grant-" + fingerprint.parse(grant) : "child";
      const file = join(folder, identity.shape.name.parse(name) + "." + suffix + ".json");
      const fd = openSync(file, constants.O_NOFOLLOW | constants.O_RDONLY);
      try {
        const attrs = fstatSync(fd);
        if (!attrs.isFile() || attrs.size > 4096 || attrs.uid !== process.getuid?.() || attrs.mode & 0o077)
          throw Error("Invalid record");
        return receipt.parse(JSON.parse(readFileSync(fd, "utf8")));
      } finally {
        closeSync(fd);
      }
    },
  };
}

export async function computer(
  command: string,
  arg: string | undefined,
  root: string,
  call: (method: string, data?: object) => Promise<unknown>,
) {
  const current = status.parse(await call("compute/status"));
  if (command === "computer-status" && !arg) return current;
  const authorize = async (input: Assignment) => {
    const assigned = status.parse(await call("compute/authorize", input).catch(() => call("compute/status")));
    if (
      assigned.state === "empty" ||
      assigned.state === "retired" ||
      assigned.id !== input.machine.id ||
      assigned.organization !== input.organization ||
      assigned.name !== input.machine.name ||
      (input.machine.reusable && (!assigned.reusable || assigned.grantId !== (await grantId(input.token))))
    )
      throw Error("Unconfirmed assignment");
  };
  if (
    command === "computer-renew" &&
    arg &&
    (current.state === "ready" || current.state === "closing") &&
    current.reusable &&
    current.name === arg &&
    current.grantId
  ) {
    const book = records(root);
    const local = book.get(arg, current.grantId);
    if (
      local.id !== current.id ||
      local.name !== arg ||
      local.organization !== current.organization ||
      local.grantId !== current.grantId
    )
      throw Error("Invalid renewal record");
    await renew(local, book.save, authorize);
    return status.parse(await call("compute/status"));
  }
  if (
    (command === "computer-provision" || command === "computer-install") &&
    arg &&
    (current.state === "empty" || current.state === "retired")
  ) {
    if (current.state === "retired" && arg !== current.organization) throw Error("Mismatched organization");
    const ready = treeStatus.nullable().parse(await call("tree/prepare-computer"));
    if (!ready)
      return {
        state: "unavailable" as const,
        reason:
          "This Working Tree exceeds the Sprite transfer limits. No Computer was requested. Check the 64-file, 128-entry, 256 KiB per file and 1 MiB total limits.",
      };
    const book = records(root);
    await allocate(tokenId.parse(arg), book.save, authorize, command === "computer-install");
    return status.parse(await call("compute/status"));
  }
  if (
    command === "computer-retry-cleanup" &&
    current.state === "pending" &&
    arg &&
    current.cleanupTicket === arg
  ) {
    return status.parse(await call("compute/retry-cleanup", { ticket: arg }));
  }
  if (
    command === "computer-retry-capture" &&
    current.state === "pending" &&
    arg &&
    current.captureTicket === arg
  ) {
    return status.parse(await call("compute/retry-capture", { ticket: arg }));
  }
  if (command === "computer-revoke" && arg) {
    const local = records(root).get(arg);
    if (
      local.name !== arg ||
      (current.state !== "empty" && current.id === local.id && current.state !== "retired")
    )
      throw Error("Computer still in use");
    const callFly = personal(local.organization);
    if (owned(callFly, local)) throw Error("Computer still exists");
    revokeChild(callFly, local);
    return { revoked: local.name };
  }
  if (
    command === "computer-keep-both" &&
    current.state === "pending" &&
    current.pending &&
    arg === current.pending.digest
  ) {
    const result = kept.parse(await call("compute/keep-both", current.pending));
    if (
      result.operation !== current.pending.operation ||
      result.digest !== arg ||
      result.revisionId !== current.pending.revisionId
    )
      throw Error("Mismatched confirmation");
    return result;
  }
  if (command === "computer-rescue" && arg && current.state === "pending" && current.pending) {
    const proof = current.pending;
    const result = rescue.parse(await call("compute/rescue", { digest: proof.digest }));
    const bytes = Buffer.from(result.data, "base64");
    if (
      result.operation !== proof.operation ||
      result.digest !== proof.digest ||
      result.revisionId !== proof.revisionId ||
      bytes.toString("base64") !== result.data ||
      createHash("sha256").update(bytes).digest("hex") !== proof.digest
    )
      throw Error("Mismatched snapshot");
    const entries = parse(bytes);
    validateCopy(entries);
    mkdirSync(arg, { mode: 0o700 });
    // Preserve the exact transfer first. It remains usable if two Linux
    // paths collide on a case-insensitive local filesystem.
    write(join(arg, "snapshot.json"), bytes);
    write(join(arg, "receipt.json"), JSON.stringify(proof) + "\n");
    const working = join(arg, "files");
    mkdirSync(working, { mode: 0o700 });
    for (const file of entries) {
      const name = join(working, file.path);
      mkdirSync(dirname(name), { recursive: true, mode: 0o700 });
      write(name, file.bytes, file.executable ? 0o700 : 0o600);
    }
    return { ...proof, files: entries.length };
  }
  throw Error("Unavailable Computer operation");
}
