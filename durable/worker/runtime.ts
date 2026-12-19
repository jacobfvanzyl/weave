import type { MiniflareWorkerConfig } from "miniflare";
// Shared local workerd setup for the restart and Dispatcher tests.
import { join } from "node:path";
import { build } from "esbuild";
import { Miniflare, Response } from "miniflare";
import { serve } from "../native/process-binding.ts";
import type { Envelope, ProcessPort } from "../native/processes.ts";

export async function runtimeFor(
  dir: string,
  bindings: Record<string, string> = {},
  processes?: ProcessPort,
) {
  const name = "NativeThread";
  const bundle = await build({
    entryPoints: [join(import.meta.dirname, "native.ts")],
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
  if (bindings.DIRECTORY_ID) {
    if (processes)
      config.env!.PROCESSES = {
        type: "fetcher",
        async handler(request) {
          const { body, status } = await serve(processes, (await request.json()) as Envelope);
          return new Response(body, { status });
        },
      };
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
