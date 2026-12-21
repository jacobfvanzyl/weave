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
  fsyncSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { z } from "zod";
import { treeStatus } from "./tree-backup.ts";
import { allocate, renew, personal, owned, childId, revokeChild, type Receipt } from "./fly-admin.ts";
import { grantId, type Assignment } from "../../compute/engine/sprites/assigned.ts";
import { stopped as pending, kept } from "../cloud/stopped.ts";
import { parse, validateCopy } from "../cloud/transfer.ts";
import { entry, manifest, readBlocks } from "../cloud/replica/store.ts";

const tokenId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const identity = z.object({
  id: tokenId,
  name: z.string().regex(/^weave-[a-f0-9-]{36}$/),
  organization: tokenId,
});
const base = { invoiceCap: z.literal(false), reservedCents: z.int().nonnegative() };
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const status = z.union([
  z.strictObject({ ...base, state: z.literal("empty"), pending: pending.optional() }),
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
const rescue = z.union([
  pending.extend({ data: z.string().max(2097152) }),
  pending.extend({ incremental: z.literal(true), revision: z.int().positive() }),
]);

async function rescueIncremental(
  proof: z.infer<typeof pending>,
  revision: number,
  directory: string,
  call: (method: string, data?: object) => Promise<unknown>,
) {
  const page = z.strictObject({ files: z.array(entry).max(512), next: z.string().max(8192).nullable() });
  const ranges = z
    .array(entry.extend({ offset: z.int().nonnegative(), data: z.string().max(6 << 20) }))
    .max(64);
  const fetch = (request: object) => call("compute/rescue-page", { digest: proof.digest, ...request });
  mkdirSync(directory, { mode: 0o700 });
  const root = join(directory, "files");
  mkdirSync(root, { mode: 0o700 });
  let fd: number | undefined;
  try {
    const result = await manifest(
      { manifest: async ({ cursor }) => page.parse(await fetch({ kind: "manifest", cursor })) },
      { base: { revision, revisionId: proof.revisionId } },
      async (files) => {
        await readBlocks(
          {
            readFiles: async ({ requests }) =>
              ranges.parse(await fetch({ kind: "files", requests })).map(({ data, ...block }) => {
                const bytes = Buffer.from(data, "base64");
                if (bytes.toString("base64") !== data) throw Error("Invalid rescue range");
                return { ...block, bytes };
              }),
          },
          { base: { revision, revisionId: proof.revisionId } },
          files,
          async (blocks) => {
            for (const block of blocks) {
              if (!block.offset) {
                if (fd !== undefined) throw Error("Unexpected file");
                const path = join(root, block.path);
                mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
                fd = openSync(
                  path,
                  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
                  block.executable ? 0o700 : 0o600,
                );
              }
              if (fd === undefined) throw Error("Missing file");
              writeFileSync(fd, block.bytes);
              if (block.offset + block.bytes.length === block.size) {
                fsyncSync(fd);
                closeSync(fd);
                fd = undefined;
              }
            }
          },
        );
      },
    );
    if (fd !== undefined || result.digest !== proof.digest) throw Error("Incomplete rescue");
    write(join(directory, "receipt.json"), JSON.stringify(proof) + "\n");
    return { ...proof, files: result.files };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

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
  if (
    (command === "computer-check-unknown" || command === "computer-release-unknown") &&
    current.state !== "empty" &&
    current.reusable &&
    current.grantId &&
    arg &&
    /^wp-[\w-]{22}$/.test(arg)
  ) {
    const local = records(root).get(current.name, current.grantId);
    if (
      local.id !== current.id ||
      local.name !== current.name ||
      local.organization !== current.organization ||
      local.grantId !== current.grantId
    )
      throw Error("Computer installation changed");
    const release = command === "computer-release-unknown";
    const result = await call(release ? "compute/release-unknown" : "compute/check-unknown", {
      id: arg,
      machine: current.id,
      grant: current.grantId,
    });
    const released = z.strictObject({
      id: z.literal(arg),
      reservation: z.literal("released"),
      at: z.int().positive(),
    });
    if (release) return released.parse(result);
    return z
      .union([released, z.strictObject({ id: z.literal(arg), reservation: z.literal("held") })])
      .parse(result);
  }
  const authorize = async (input: Assignment) => {
    const assigned = status.parse(
      await call("compute/authorize", input).catch(() => call("compute/status")),
    );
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
    const ready = treeStatus
      .nullable()
      .parse(await call(command === "computer-install" ? "tree/status" : "tree/prepare-computer"));
    if (!ready)
      return {
        state: "unavailable" as const,
        reason:
          "This Working Tree exceeds the disposable snapshot limits. No Computer was requested. Use a reusable Sprite for incremental transfer.",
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
    (current.state === "pending" || current.state === "empty") &&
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
  if (
    command === "computer-rescue" &&
    arg &&
    (current.state === "pending" || current.state === "empty") &&
    current.pending
  ) {
    const proof = current.pending;
    const result = rescue.parse(await call("compute/rescue", { digest: proof.digest }));
    if ("incremental" in result) {
      if (
        result.digest !== proof.digest ||
        result.operation !== proof.operation ||
        result.revisionId !== proof.revisionId
      )
        throw Error("Changed recovery");
      return rescueIncremental(proof, result.revision, arg, call);
    }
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
