import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "weave-edge",
    compatibilityDate: "2026-10-23",
    entrypoint,
    exports: {
      Mailbox: exports.durableObject({ storage: "sqlite" }),
    },
    env: {
      ENROLLMENT: bindings.secret(),
    },
  },
});
