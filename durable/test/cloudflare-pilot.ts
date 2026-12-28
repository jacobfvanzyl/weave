// This deliberately narrow measurement adapter is only for the three
// Sandbox Zero test commands. Direct owns a verified local staging copy.
// Only fixture results can be written back to it, never provider paths.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Template } from "../../compute/engine/sandbox.ts";
import type { DirectoryAdapter } from "../../compute/node/embedding.ts";
import { origin } from "../../compute/adapters/local.ts";
import { outputs, workloads, type Step } from "../../cloud/sandbox/workload.ts";

export type Transport = (path: string, data?: string) => Promise<Response>;
export function managed(url: string, key: string): Transport {
  if (
    !/^https:\/\/weave-wve381-[0-9a-f]{8}\.[a-z0-9-]+\.workers\.dev$/.test(url) ||
    !/^[a-f0-9]{64}$/.test(key)
  )
    throw Error("Expected an isolated Sandbox pilot and a temporary grant");
  return async (path, body) =>
    fetch(url + path, {
      method: "POST",
      redirect: "error",
      headers: { Authorization: "Bearer " + key },
      body,
      signal: AbortSignal.timeout(90000),
    });
}

const proof = z.object({
  id: z.uuid(),
  step: z.enum(["cold", "warm", "recover"]),
  dispatchMs: z.int().nonnegative(),
  code: z.int(),
  stdout: z.string().max(2048),
  value: z.string().max(32).nullable(),
});
export function cfPilot(
  directory: DirectoryAdapter,
  send: Transport,
  route: string,
  slot: "a" | "b",
  metrics: unknown[],
): Template {
  const unsupported = async () => {
    throw Error("Unsupported by fixed Cloudflare workload");
  };
  return {
    id: "cf-pilot",
    route: route + "/" + slot,
    image: "cloudflare/debian-trixie",
    capabilities: { os: "linux", arch: "x86_64", tools: ["node", "bash"] },
    online: () => true,
    open(instance, db) {
      db.exec(
        "CREATE TABLE IF NOT EXISTS pilot_runs(id TEXT PRIMARY KEY, instance TEXT, step TEXT, work TEXT)",
      );
      const path = "/" + slot + "/" + instance + "/";
      const results = new Map<string, z.infer<typeof proof>>();
      async function call(action: string, body?: string) {
        const r = await send(path + action, body);
        if (!r.ok) throw Error("Cloudflare " + action.split("/")[0] + " returned " + r.status);
        return r.json();
      }
      async function running(action: string) {
        return z.object({ running: z.boolean() }).parse(await call(action)).running;
      }
      async function accept(id: string, data: unknown) {
        const r = proof.parse(data);
        const row = db.prepare("SELECT * FROM pilot_runs WHERE id=? AND instance=?").get(id, instance);
        if (!row || r.id !== id || r.step !== row.step) throw Error("Wrong Cloudflare receipt");
        results.set(id, r);
        return origin(id);
      }
      return {
        async exists() {
          if (await running("status")) return true;
          // Compute calls this only between settled commands. Retire a
          // vanished receiver before binding a fresh generation to the slot.
          if (await running("stop")) throw Error("Lost instance still running");
          return false;
        },
        async acquire() {
          if (!(await running("start"))) throw Error("Cloudflare instance lost");
        },
        async destroy() {
          if ((await running("stop")) || (await running("status"))) throw Error("Release unconfirmed");
        },
        async close() {},
        async start(l) {
          if (!("script" in l) || !l.directory || l.size) throw Error("Expected fixed pilot command");
          const step = (Object.keys(workloads) as Step[]).find((k) => workloads[k] === l.script);
          if (!step) throw Error("Unknown pilot command");
          const work = directory.directory!("cf-pilot", l.directory);
          const read = (p: string) => readFileSync(join(work, p), "utf8");
          const sources = readdirSync(join(work, "compute"), { recursive: true, encoding: "utf8" })
            .filter((p) => p.endsWith(".ts"))
            .sort()
            .map((p) => [p, read("compute/" + p)]);
          const digest = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
          const body = JSON.stringify({
            notes: read("notes"),
            result: existsSync(join(work, "result")) ? read("result") : undefined,
            sources: step === "warm" ? undefined : sources,
            digest,
          });
          db.prepare("INSERT INTO pilot_runs VALUES(?,?,?,?)").run(l.id, instance, step, work);
          const before = performance.now();
          const remote = await accept(l.id, await call(step + "/" + l.id, body));
          metrics.push({
            step,
            inputBytes: Buffer.byteLength(body),
            roundTripMs: Math.round(performance.now() - before),
            workerDispatchMs: results.get(l.id)!.dispatchMs,
          });
          return remote;
        },
        async lookup(id) {
          if (results.has(id)) return origin(id);
          return accept(id, await call("lookup/" + id));
        },
        async read(remote) {
          const id = remote.process;
          const r = results.get(id) ?? proof.parse(await call("lookup/" + id));
          await accept(id, r);
          const row = db.prepare("SELECT work FROM pilot_runs WHERE id=? AND instance=?").get(id, instance)!;
          if (r.value !== null) {
            const dest = join(String(row.work), outputs[r.step]);
            if (!existsSync(dest)) writeFileSync(dest, r.value, { flag: "wx" });
            else if (readFileSync(dest, "utf8") !== r.value) throw Error("Staged return changed");
          }
          const bytes = Buffer.from(r.stdout);
          return {
            next: { ...remote, stdout: bytes.length },
            output: remote.stdout ? [] : [{ stream: "stdout", bytes }],
            exit: { kind: "exited", code: r.code },
          };
        },
        write: unsupported,
        stop: unsupported,
        resize: unsupported,
      };
    },
  };
}
