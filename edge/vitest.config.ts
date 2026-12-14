import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      config: true,
      miniflare: { bindings: { ENROLLMENT: "fixture-".repeat(8) } },
    }),
  ],
});
