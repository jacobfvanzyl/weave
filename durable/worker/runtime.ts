import type { MiniflareWorkerConfig } from "miniflare";
// Shared local workerd setup for the restart and Dispatcher tests.
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

export async function runtimeFor(dir: string, bindings: Record<string, string> = {}, native = false) {
  const name = native ? "NativeThread" : "ThreadProbe";
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, native ? "native.ts" : "probe.ts")],
    format: "esm",
    external: ["cloudflare:*"],
    bundle: true,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    write: false,
  });
  const config: MiniflareWorkerConfig = {
    name: "probe",
    compatibilityDate: "2026-10-23",
    manifest: {
      mainModule: "probe.mjs",
      modulesRoot: import.meta.dirname,
      modules: { "probe.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
    },
    env: { THREADS: { type: "durable-object", worker: "probe", exportName: name } },
    exports: { [name]: { type: "durable-object", storage: "sqlite" } },
  };
  if (native && bindings.DIRECTORY_ID) {
    config.env!.DIRECTORIES = { type: "durable-object", worker: "probe", exportName: "ThreadDirectory" };
    config.exports!.ThreadDirectory = { type: "durable-object", storage: "sqlite" };
  }
  for (const [key, value] of Object.entries(bindings)) config.env![key] = { type: "text", value };
  return (port = 0) =>
    new Miniflare({
      port,
      host: "127.0.0.1",
      workers: [{ config }],
      resourcePersistencePath: dir,
      cf: false,
    });
}

// Miniflare erases the RPC methods on its namespace proxy.
export async function probe(runtime: Miniflare, id: string) {
  const ns = await runtime.getDurableObjectNamespace("THREADS");
  return ns.getByName(id) as unknown as Pick<
    import("./probe.ts").ThreadProbe,
    "submit" | "read" | "complete" | "cancel" | "answer" | "collectorWaiting"
  >;
}
