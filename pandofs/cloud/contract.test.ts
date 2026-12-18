import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { Buffer } from "node:buffer";
import { TreeClient, TreeError, digest } from "@pandofs/contracts/sdk";
import { repository } from "./repository.ts";
import { service } from "./service.ts";
import { sample } from "../../durable/cloud/checkout.ts";
import { WorkingTree } from "../working-tree.ts";

// Called with a fresh Miniflare R2 binding. Losing a reply after the CAS is
// different from a failed upload. Reopen the real database on each recovery.
export async function contract(bucket: R2Bucket, file: string) {
  let db = new DatabaseSync(file);
  let fault = "";
  const connection = new Proxy(bucket, {
    get(target, prop) {
      if (prop === "put")
        return async (
          key: string,
          ...args: Parameters<R2Bucket["put"]> extends [string, ...infer R] ? R : never
        ) => {
          if (fault === "offline" && key.startsWith("v1/sha256/")) throw Error("offline");
          const written = await target.put(key, ...args);
          if (fault === "reply" && key === "pfs-current-v1") throw Error("reply");
          return written;
        };
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const reopen = () => {
    db.close();
    db = new DatabaseSync(file);
    fault = "";
    return repository(connection, (sql, ...args) => db.prepare(sql).all(...args));
  };
  let store = reopen();
  const client = new TreeClient(sample, (r) => service(store, r));
  const tree = () => new WorkingTree(client, db);
  const error = (code: string) => (e: unknown) => e instanceof TreeError && e.code === code;
  try {
    const base = (await store.open()).head;
    assert.equal(await tree().head(), 1);
    const revision = tree().id(1);
    assert.equal((await tree().read(1, "notes")).toString(), "an example\n");
    assert.equal((await client.request({ kind: "stat", revision, path: "src" })).node.kind, "directory");
    assert.deepEqual(
      (await client.request({ kind: "browse", revision, path: "" })).items.map((i) => i.path),
      ["notes", "src"],
    );
    assert.deepEqual(
      (await client.request({ kind: "search", revision, path: "", query: "example" })).items.map(
        (i) => i.offset,
      ),
      [3],
    );
    assert.deepEqual(
      (await client.request({ kind: "glob", revision, path: "", pattern: "**/*.txt" })).items.map(
        (i) => i.path,
      ),
      ["src/main.txt"],
    );
    await assert.rejects(() => service(store, { kind: "head", tree: "elsewhere" }), error("forbidden"));
    await assert.rejects(() => tree().read(1, "../other"), error("forbidden"));

    const copy = await store.checkout(base);
    const changed = { path: "src/item", bytes: Buffer.from("unpublished"), executable: true };
    const proposal = { operation: "run", base, files: [...copy.files, changed] };
    const before = (await bucket.list()).objects.length;
    for (const path of [
      ".ENV.dev",
      "foo/.git/config",
      "build/log",
      "node_modules/main",
      "./bad",
      "C:/Users/key",
      "a\nb",
      "a\\b",
    ]) {
      await assert.rejects(
        () => store.publish({ ...proposal, files: [...proposal.files, { ...changed, path }] }),
        error("forbidden"),
      );
    }
    for (const path of ["notes/a", "SRC/ok", "src/ITEM", "src", "notes"]) {
      await assert.rejects(
        () => store.publish({ ...proposal, files: [...proposal.files, { ...changed, path }] }),
        error("conflict"),
      );
    }
    assert.equal((await bucket.list()).objects.length, before);
    fault = "offline";
    await assert.rejects(() => store.publish(proposal), /offline/);
    store = reopen();
    assert.equal(await tree().head(), 1);
    const oldPointer = await (await bucket.get("pfs-current-v1"))!.text();
    fault = "reply";
    await assert.rejects(() => store.publish(proposal), /reply/);
    store = reopen();
    assert.equal(await tree().head(), 2);
    const receipt = await store.publish(proposal);
    assert.equal(receipt.kind, "published");
    assert.equal((await tree().read(2, "src/item")).toString(), "unpublished");
    assert.deepEqual(await store.publish({ ...proposal, operation: "stale" }), { kind: "conflict" });
    await assert.rejects(() => store.checkout(base), error("conflict"));
    await assert.rejects(() => store.publish({ ...proposal, files: copy.files }), error("conflict"));
    await assert.rejects(() => tree().edit(1, "notes", Buffer.from("stale"), "a"), error("conflict"));
    assert.equal(await tree().edit(2, "notes", Buffer.from("review"), "b"), 3);
    const renamed = await client.request({
      kind: "rename",
      operation: "rename",
      revision: tree().id(3),
      path: "notes",
      to: "memo",
    });
    await client.request({ kind: "delete", operation: "delete", revision: renamed.revision, path: "memo" });
    store = reopen();
    assert.equal(await tree().head(), 5);
    assert.deepEqual(await store.publish(proposal), receipt);
    await assert.rejects(() => tree().read(5, "memo"), error("missing"));
    assert.equal((await tree().read(4, "memo")).toString(), "review");

    const head = await (await bucket.get("pfs-current-v1"))!.text();
    await bucket.put("pfs-current-v1", oldPointer);
    await assert.rejects(() => tree().head(), error("conflict"));
    await bucket.delete("pfs-current-v1");
    await assert.rejects(() => tree().head(), error("conflict"));
    await bucket.put("pfs-current-v1", head);
    const sum = digest("blob", changed.bytes);
    await bucket.put("v1/sha256/blob/" + sum.slice(0, 2) + "/" + sum.slice(2), "corrupt");
    await assert.rejects(() => tree().read(5, "src/item"), error("invalid"));
  } finally {
    db.close();
  }
}
