// Timings and counts only. Never log file names, contents, command IDs or grants.
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs";
import * as cp from "node:child_process";
import * as selection from "./selection.ts";
import { helper as local } from "./helper.ts";
import { client as remote } from "./connected.ts";
export * from "./helper.ts";
export { listener } from "./connected.ts";
export { existsSync } from "node:fs";

const context = new AsyncLocalStorage();
function record(name, start) {
  const metrics = context.getStore();
  if (!metrics) return;
  const bucket = (metrics[name] ??= { n: 0, ms: 0 });
  bucket.ms += performance.now() - start;
  bucket.n++;
}
function timed(name, fn) {
  return (...args) => {
    const start = performance.now();
    try {
      return fn(...args);
    } finally {
      record(name, start);
    }
  };
}

// System calls are nested inside the selection and authorization totals.
export const realpathSync = timed("realpath", fs.realpathSync);
export const lstatSync = timed("lstat", fs.lstatSync);
export const execFileSync = timed("git", cp.execFileSync);
export const select = timed("select", selection.select);
export const authorized = timed("authorize", selection.authorized);
export const unchanged = timed("identity", selection.unchanged);
export const inspect = timed("inspect", selection.inspect);

// Only the disposable verifier built with profile-handover.patch supplies
// these nested clocks. Never copy arbitrary response fields into the log.
function reads(phase, stats) {
  const metrics = context.getStore();
  if (!metrics || !stats) return;
  for (const key of ["hashedFiles", "hashedBytes", "reusedFiles", "reusedBytes"]) {
    const n = stats[key];
    if (!Number.isSafeInteger(n) || n < 0) continue;
    const bucket = (metrics[phase + "." + key] ??= { n: 0, ms: 0 });
    bucket.n += n;
  }
}

function handover(profile) {
  const metrics = context.getStore();
  if (!metrics || !profile) return;
  reads("handover.before", profile.reads?.before);
  reads("handover.after", profile.reads?.after);
  const phases = [
    "total", "before", "check", "change", "after", "verify", "audit", "save", "observe",
    "file", "dir", "parent", "contains", "open", "chown", "sync",
  ];
  for (const key of phases) {
    const pair = profile[key];
    if (!Array.isArray(pair) || pair.length !== 2 || !pair.every((v) => Number.isSafeInteger(v) && v >= 0))
      continue;
    const bucket = (metrics["handover." + key] ??= { n: 0, ms: 0 });
    bucket.n += pair[0];
    bucket.ms += pair[1] / 1e6;
  }
}

function peer(open) {
  return (...args) => {
    const original = open(...args);
    return {
      // The receiver consumes the lazy sender. Count their joint wall time once.
      send: original.send,
      async run(request, body) {
        const start = performance.now();
        try {
          const result = await original.run(request, body);
          if (request.kind === "handover") handover(result.handoverProfile);
          if (request.kind === "receive") reads(request.side + ".receive.final", result.receiveProfile);
          return result;
        } finally {
          record(request.side + "." + request.kind, start);
        }
      },
    };
  };
}
export const helper = peer(local);
export const client = peer(remote);

export function profile(Base) {
  class Profiled extends Base {}
  for (const phase of ["claim", "prepare", "verify", "capture"]) {
    Profiled.prototype[phase] = function (...args) {
      const metrics = {};
      return context.run(metrics, async () => {
        const start = performance.now();
        const result = await Base.prototype[phase].apply(this, args);
        const ms = Math.round(performance.now() - start);
        for (const entry of Object.values(metrics)) entry.ms = Math.round(entry.ms * 10) / 10;
        console.log("direct-profile", JSON.stringify({ phase, ms, metrics }));
        return result;
      });
    };
  }
  return Profiled;
}
