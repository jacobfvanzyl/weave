// Shared local workerd setup for the restart and Dispatcher tests.
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

export async function runtimeFor(dir, bindings = {}) {
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "probe.mjs")],
    format: "esm",
    external: ["cloudflare:*"],
    bundle: true,
    platform: "neutral",
    conditions: ["workerd", "worker", "browser"],
    write: false,
  });
  const config = {
    name: "probe",
    compatibilityDate: "2026-10-23",
    manifest: {
      mainModule: "probe.mjs",
      modulesRoot: import.meta.dirname,
      modules: { "probe.mjs": { type: "esm", contents: bundle.outputFiles[0].text } },
    },
    env: { THREADS: { type: "durable-object", worker: "probe", exportName: "ThreadProbe" } },
    exports: { ThreadProbe: { type: "durable-object", storage: "sqlite" } },
  };
  for (const [key, value] of Object.entries(bindings)) config.env[key] = { type: "text", value };
  return (port = 0) =>
    new Miniflare({
      port,
      host: "127.0.0.1",
      workers: [{ config }],
      resourcePersistencePath: dir,
      cf: false,
    });
}
