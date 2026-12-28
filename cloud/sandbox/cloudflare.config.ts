import { bindings, defineConfig, defineContainer, exports } from "cf/config";
import * as entrypoint from "./worker.ts" with { type: "cf-worker" };

const name = process.env.PILOT_NAME ?? "";
if (!/^weave-wve381-[a-f0-9]{8}$/.test(name)) throw Error("Use an isolated pilot name");
const container = defineContainer({
  name: name + "-linux",
  schedulingPolicy: "durable-object",
  ssh: { enabled: false },
  observability: { enabled: false },
});
export default defineConfig({
  worker: {
    name,
    entrypoint,
    compatibilityDate: "2026-12-10",
    workersDev: true,
    previewUrls: false,
    observability: { enabled: false },
    exports: { Pilot: exports.durableObject({ storage: "sqlite", container }) },
    env: {
      BOXES: bindings.durableObject({ worker: name, exportName: "Pilot" }),
      PILOT_KEY: bindings.secret(),
      EXPIRES: bindings.text(String(Date.now() + 15 * 60_000)),
    },
  },
  containers: [container],
});
