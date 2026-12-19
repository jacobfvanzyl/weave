import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./dist/worker.mjs" with { type: "cf-worker" };

const name = "weave";
const object = (exportName: string) => bindings.durableObject({ worker: name, exportName });

export default defineConfig({
  worker: {
    name,
    compatibilityDate: "2026-10-23",
    compatibilityFlags: ["nodejs_compat"],
    workersDev: true,
    previewUrls: false,
    observability: { enabled: false },
    entrypoint,
    exports: {
      Dispatcher: exports.durableObject({ storage: "sqlite" }),
      Authority: exports.durableObject({ storage: "sqlite" }),
      Compute: exports.durableObject({ storage: "sqlite" }),
      Tree: exports.durableObject({ storage: "sqlite" }),
      ModelGrant: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      DISPATCHERS: object("Dispatcher"),
      THREADS: object("Authority"),
      MODEL: object("ModelGrant"),
      TREES: object("Tree"),
      COMPUTE: object("Compute"),
      BUCKET: bindings.r2({ name: "weave-personal-tree" }),
      PUBLIC_URL: bindings.secret(),
      OWNER_KEY: bindings.secret(),
      // Still blocked until the owner checks a dedicated grant from this Worker.
      CHATGPT_INFERENCE: bindings.text("verified"),
      COMPUTE_MCP: bindings.text("enabled"),
      MODEL_SEAL: bindings.secret(),
    },
  },
});
