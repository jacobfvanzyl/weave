// Shared local workerd setup for the restart and Dispatcher tests.
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

export async function runtimeFor(dir, bindings = {}, native = false) {
  const name = native ? "NativeThread" : "ThreadProbe";
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, native ? "native.mjs" : "probe.mjs")],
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
    env: { THREADS: { type: "durable-object", worker: "probe", exportName: name } },
    exports: { [name]: { type: "durable-object", storage: "sqlite" } },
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
