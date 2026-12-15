import { randomBytes } from "node:crypto";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      main: "./worker/probe.mjs",
      remoteBindings: false,
      miniflare: {
        compatibilityDate: "2026-10-23",
        bindings: {
          placement: true,
          THREAD_ID: "wt-test012345678901234567",
          CLIENT_SECRET: randomBytes(32).toString("base64url"),
          BRIDGE_SECRET: randomBytes(32).toString("base64url"),
        },
        durableObjects: { THREADS: { className: "ThreadProbe", useSQLite: true } },
      },
    }),
  ],
  test: { include: ["worker/*.test.mjs"] },
});
