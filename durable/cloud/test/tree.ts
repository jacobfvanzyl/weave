import type { TestContext } from "node:test";
import { stage } from "./runtime.ts";
import { simulatedAccount } from "./subscription.ts";
import { profile } from "../checkout.ts";

export async function withTree(
  t: TestContext,
  { signIn = true }: { signIn?: boolean } = {},
  configure?: Parameters<typeof stage>[2],
) {
  const account = simulatedAccount();
  const p = await stage(t, "with-pando", (c, dev) => {
    account.configure(c, dev);
    c.env!.BUCKET = { type: "r2", name: "synthetic" };
    c.env!.PANDOFS_PROFILE = { type: "text", value: profile };
    c.env!.TREES = { type: "durable-object", worker: c.name, exportName: "Tree" };
    c.exports!.Tree = { type: "durable-object", storage: "sqlite" };
    configure?.(c, dev);
  });
  if (signIn) await account.login(p);
  return { p, usage: account.usage, bucket: () => p.runtime.getR2Bucket("BUCKET") };
}
