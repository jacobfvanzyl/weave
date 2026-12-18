import { randomBytes } from "node:crypto";
import type { TestContext } from "node:test";
import { stage } from "./runtime.ts";

// Same bundle, RPC bindings and blocked inference gate as the live service.
// All external requests are refused by the runtime's loopback harness.
export function privateTree(t: TestContext, configure?: Parameters<typeof stage>[2]) {
  return stage(t, "production", (cfg, dev) => {
    cfg.compatibilityFlags = ["nodejs_compat"];
    for (const [key, exportName] of [
      ["MODEL", "ModelGrant"],
      ["TREES", "Tree"],
    ]) {
      cfg.env![key] = { type: "durable-object", worker: cfg.name, exportName };
      cfg.exports![exportName] = { type: "durable-object", storage: "sqlite" };
    }
    cfg.env!.CHATGPT_INFERENCE = { type: "text", value: "verified" };
    cfg.env!.MODEL_SEAL = { type: "text", value: randomBytes(32).toString("base64url") };
    cfg.env!.BUCKET = { type: "r2", name: "empty-private-bucket" };
    configure?.(cfg, dev);
  });
}

export const bootstrap = { confirm: "initialize-empty" };
