import { randomUUID } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./worker/probe.mjs",
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-10-23",
        bindings: { PROBE_TOKEN: randomUUID() },
        durableObjects: { THREADS: { className: "ThreadProbe", useSQLite: true } },
      },
    }),
  ],
  test: { include: ["worker/*.test.mjs"] },
});
