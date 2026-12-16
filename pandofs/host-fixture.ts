// Synthetic native Computer shared by local and S3 integration tests.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { resolveEnvironment } from "../durable/compute/environment.ts";

export const host = resolve("../target/debug/weave-compute-host");
export function nativeComputer(tree: string) {
  const plan = resolveEnvironment({
    tree,
    environment: { id: "native", version: "1", setup: "printf local-host-setup >> .cache/installed" },
  });
  const placement = {
    tree,
    computer: {
      id: "mac",
      lifetime: "permanent" as const,
      capabilities: {
        os: process.platform === "darwin" ? "macos" : "linux",
        arch: process.arch === "arm64" ? "aarch64" : "x86_64",
        tools: ["bash"],
      },
    },
    environment: plan.environment,
    profile: { id: "test", trust: "personal", requires: {} },
  };
  return { placement, plan };
}

export async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 250; i++) {
    if (await check()) return;
    await sleep(20);
  }
  assert.fail("Timed out waiting for Host");
}
