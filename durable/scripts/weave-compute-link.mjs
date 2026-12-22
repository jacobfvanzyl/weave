#!/usr/bin/env node
// Configure an existing private controller. This command never contacts
// Weave. Only its public request may be pasted into the trusted MCP tool.
import { randomBytes, createHash } from "node:crypto";
import { lstatSync, readFileSync, renameSync, openSync, closeSync, fsyncSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, isAbsolute } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";

function check(ok) {
  if (!ok) throw Error("Check the private Compute registration, installation and target");
}
function privateFile(path, dir = false) {
  const s = lstatSync(path);
  check(
    (dir ? s.isDirectory() : s.isFile() && s.nlink === 1) && s.uid === process.getuid() && !(s.mode & 0o077),
  );
  if (!dir) return readFileSync(path, "utf8");
}
function create(path, data) {
  const file = openSync(path, "wx", 0o600);
  try {
    writeFileSync(file, data);
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
}
const home = process.env.COMPUTE_HOME || join(homedir(), ".local", "state", "compute");
const path = join(home, "config.json");
const keyFile = join(home, "managed.key");
const id = "fly-sprite";
function registration(origin, target) {
  const u = new URL(origin);
  check(
    u.origin === origin &&
      (u.protocol === "https:" || (u.protocol === "http:" && u.hostname === "127.0.0.1")) &&
      /^[0-9a-f]{64}$/.test(target),
  );
  return {
    id,
    kind: "relay",
    target,
    endpoint: origin + "/compute/direct",
    keyFile,
    uid: 23456,
    gid: 23456,
    monthlyLimitMicros: 5000000,
    maxRuntimeMs: 3600000,
  };
}
function main() {
  process.umask(0o077);
  check(isAbsolute(home));
  privateFile(home, true);
  const raw = privateFile(path),
    config = JSON.parse(raw);
  check(
    config.workspace?.options?.trustedLocal &&
      isAbsolute(config.workspace.module) &&
      isAbsolute(config.workspace.options.binary) &&
      Array.isArray(config.computers),
  );
  const current = config.computers.find((c) => c.id === id || c.descriptor?.id === id);
  const args = process.argv.slice(2);
  const setup = args.length === 3 && args[0] === "install";
  if (!setup && args.length) throw Error("Usage: weave-compute-link [install ORIGIN TARGET]");
  if (setup) {
    const next = registration(args[1], args[2]);
    if (current) check(isDeepStrictEqual(current, next));
    else {
      // The controller holds this lock for the lifetime of any command.
      const db = new DatabaseSync(join(home, "lock.sqlite"));
      db.exec("BEGIN EXCLUSIVE");
      try {
        check(privateFile(path) === raw);
        // A crash after fsync can leave this installation's private key
        // behind. Validate it before committing the configuration.
        try {
          create(keyFile, randomBytes(32).toString("hex"));
        } catch (e) {
          if (e?.code !== "EEXIST") throw e;
        }
        check(/^[a-f0-9]{64}$/.test(privateFile(keyFile)));
        config.computers.push(next);
        config.workspace.options.assignedVerifier = true;
        const staged = path + "." + randomBytes(8).toString("hex");
        create(staged, JSON.stringify(config) + "\n");
        renameSync(staged, path);
        const dir = openSync(home, "r");
        try {
          fsyncSync(dir);
        } finally {
          closeSync(dir);
        }
      } finally {
        db.close();
      }
    }
  }
  const reg = config.computers.find((c) => c.id === id);
  check(reg && config.workspace.options.assignedVerifier);
  const origin = new URL(reg.endpoint).origin;
  check(isDeepStrictEqual(reg, registration(origin, reg.target)));
  const secret = privateFile(keyFile);
  check(/^[a-f0-9]{64}$/.test(secret));
  const request = createHash("sha256")
    .update("compute-relay/v1:" + secret)
    .digest("hex");
  console.log(
    JSON.stringify({
      origin,
      computer: id,
      tool: "weave_link_compute",
      arguments: { request, target: reg.target },
    }),
  );
}
try {
  main();
} catch (e) {
  console.error(
    e?.code === "ERR_SQLITE_ERROR"
      ? "The Compute controller is active. Wait for idle before installing."
      : "Cannot confirm the private Compute installation. Check the original configuration and permissions.",
  );
  process.exitCode = 1;
}
