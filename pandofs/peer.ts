// Runs in a private, temporary Linux directory under the SSH test harness.
// The only authority used by this Computer is its forwarded loopback store.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { PermanentAttachments, TreeCatalog } from "./index.ts";

const [moto, project] = process.argv.slice(2);
mkdirSync("owner", { mode: 0o700 });
const options = {
  mode: "--unencrypted-dev",
  repository: { moto, bucket: "weave-shared" },
  privateDirectory: resolve("owner"),
  binary: resolve("weave-replica"),
} as const;
// Start without the original catalog or even the Working Tree ID.
const db = new DatabaseSync("owner/trees.db");
const catalog = new TreeCatalog(db, {
  mode: options.mode,
  repository: options.repository,
  binary: resolve("weave-import"),
});
await catalog.refresh(project);
const { tree } = catalog.select(project);
db.close();
let owner = new PermanentAttachments(options);
try {
  const peer = await owner.attach(tree, resolve("checkout"));
  console.log(tree);
  for await (const line of createInterface({ input: process.stdin })) {
    const { revision, action } = JSON.parse(line);
    await owner.waitApplied(peer.id, revision, 30000);
    if (action === "reply") {
      assert.equal(readFileSync("checkout/from-mac", "utf8"), "mac");
      assert.equal(readFileSync("checkout/source", "utf8"), "Pi");
      await owner.close();
      owner = new PermanentAttachments(options);
      assert.equal(owner.list()[0].replica, peer.replica);
      writeFileSync("checkout/from-linux", "linux");
      console.log("restarted");
    } else {
      assert.equal(action, "finish");
      assert.equal(readFileSync("checkout/from-linux", "utf8"), "linux");
      await owner.detach(peer.id);
      console.log("detached");
      break;
    }
  }
} finally {
  await owner.close();
}
