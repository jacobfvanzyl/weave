import type { TestContext } from "node:test";
import { stage } from "./runtime.ts";
import { simulatedAccount } from "./subscription.ts";
import { profile } from "../checkout.ts";

export async function withTree(t: TestContext, mode = profile, configure?: Parameters<typeof stage>[2]) {
  const account = simulatedAccount();
  const p = await stage(t, "with-pando", (c, dev) => {
    account.configure(c, dev);
    c.env!.BUCKET = { type: "r2", name: "synthetic" };
    c.env!.PANDOFS_PROFILE = { type: "text", value: mode };
    c.env!.TREES = { type: "durable-object", worker: c.name, exportName: "Tree" };
    c.exports!.Tree = { type: "durable-object", storage: "sqlite" };
    configure?.(c, dev);
  });
  const signedIn = await (await p.post("model/login", { confirm: "device-code" })).text();
  if (!signedIn.includes('"configured":true')) throw Error("Fake sign-in failed");
  return { p, usage: account.usage, bucket: () => p.runtime.getR2Bucket("BUCKET") };
}
