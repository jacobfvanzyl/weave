import { test } from "node:test";
import assert from "node:assert/strict";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";
import type { TreeAction } from "../../../protocol/thread/v2.ts";
import { verifyArchive, flushArchive } from "../../scripts/tree-backup.ts";
import { simulatedAccount } from "./subscription.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 60000 };
type Device = Awaited<ReturnType<typeof pair>>;
async function create(device: Device, name: string, key = name) {
  const value = await device.catalog({ kind: "createProject", name, key });
  assert.equal(value.kind, "project", JSON.stringify(value));
  return value.project;
}
async function tree(device: Device, project: string, action: TreeAction) {
  const reply = await device.catalog({ kind: "projectTree", project, action });
  assert.equal(reply.kind, "tree", JSON.stringify(reply));
  return reply.result;
}
test(
  "same paths stay in independent Projects across a lost reply, signed download and restart",
  options,
  async (t) => {
    const p = await privateTree(t);
    const first = await p.operator<{ revisionId: string }>("tree/initialize", bootstrap);
    const a = await pair(p),
      b = await pair(p);
    const red = await create(a, "Red"),
      blue = await create(b, "Blue");
    assert.deepEqual(await create(b, "Red"), red);
    assert.notEqual(red.id, blue.id);
    for (const [name, key] of [
      ["RED", "other"],
      ["purple", "Blue"],
      ["..", "dir"],
      ["working", "x"],
    ])
      assert.equal((await a.catalog({ kind: "createProject", name, key })).kind, "error");
    assert.equal(
      (await b.catalog({ kind: "projectTree", project: "working", action: { kind: "list" } })).kind,
      "error",
    );
    const path = "index.md";
    const empty = await tree(a, red.id, { kind: "list" });
    const other = await tree(b, blue.id, { kind: "list" });
    assert.equal(empty.kind, "list");
    assert.equal(other.kind, "list");
    assert.notEqual(empty.revision, other.revision);
    assert.notEqual(empty.revision, first.revisionId);
    const write = { kind: "write", path, key: "edit", expected: empty.revision, data: btoa("red") } as const;
    assert.equal((await tree(b, blue.id, write)).kind, "refused");
    const saved = await tree(a, red.id, write);
    assert.equal(saved.kind, "saved");
    assert.equal(
      (await tree(b, blue.id, { ...write, expected: other.revision, data: btoa("blue") })).kind,
      "saved",
    );
    const linked = await a.catalog({ kind: "projectThread", key: "linked", project: red.id });
    assert.equal(linked.kind, "created");
    assert.equal((await b.catalog({ kind: "create", key: "linked" })).kind, "error");
    assert.equal((await b.catalog({ kind: "projectThread", key: "linked", project: blue.id })).kind, "error");
    await p.restart();
    assert.deepEqual(await b.catalog({ kind: "projects" }), {
      kind: "projects",
      projects: [red, blue],
      links: [{ project: red.id, threadId: linked.threadId }],
    });
    assert.deepEqual(await tree(b, red.id, write), saved);
    const original = await a.catalog({ kind: "tree", action: { kind: "list" } });
    assert.ok(
      original.kind === "tree" &&
        original.result.kind === "list" &&
        original.result.revision === first.revisionId &&
        !original.result.items.length,
    );
    const get = (headers: Headers) => fetch(p.origin + "/tree/file", { headers, redirect: "error" });
    const headers = b.downloadHeaders(path, undefined, undefined, undefined, red.id);
    headers.set("X-Weave-Project", blue.id);
    assert.equal((await get(headers)).status, 403);
    for (const { id, name } of [red, blue]) {
      const file = await get(a.downloadHeaders(path, undefined, undefined, undefined, id));
      assert.equal(file.status, 200);
      assert.equal(await file.text(), name.toLowerCase());
      const status = await p.operator<{ revision: number; tree: string }>("tree/verify", { project: id });
      assert.equal(status.revision, 2);
      assert.equal(status.tree, id);
      assert.deepEqual(
        await verifyArchive((method, data) => p.operator(method, { ...data, project: id })),
        status,
      );
    }
    const index = async (project?: string) =>
      (
        await p.operator<{ entries: { key: string }[] }>("tree/archive", {
          cursor: null,
          ...(project ? { project } : {}),
        })
      ).entries.map((e) => e.key);
    assert.deepEqual(await flushArchive(p.operator, true), first);
    const originalKeys = await index();
    assert.ok(originalKeys.includes("pandofs.private"));
    assert.ok(originalKeys.every((k) => !k.includes("/")));
    const redKeys = await index(red.id);
    assert.ok(redKeys.every((k) => !k.includes("/")) && redKeys.length > originalKeys.length);
  },
);

test("Pi keeps the Thread's Project after another selection, approval and restart", options, async (t) => {
  const { configure, login, usage } = simulatedAccount();
  const p = await privateTree(t, configure);
  await p.operator("tree/initialize", bootstrap);
  await login(p);
  const mac = await pair(p),
    pad = await pair(p);
  const red = await create(mac, "One");
  const linked = await mac.catalog({ kind: "projectThread", project: red.id, key: "first" });
  assert.equal(linked.kind, "created");
  const thread = await mac.thread(linked.threadId);
  usage.reply = () => ({
    call_id: "write",
    name: "weave_edit",
    arguments: JSON.stringify({ path: "example", text: "only one" }),
  });
  await thread.submit("edit", "Write");
  const { pending } = await thread.until("state", (s) => !!s.pending);
  assert.ok(pending);
  thread.close();
  const blue = await create(pad, "Two");
  assert.equal(
    (await pad.catalog({ kind: "projectThread", project: blue.id, key: "second" })).kind,
    "created",
  );
  usage.reply = () => "Finished.";
  await p.restart();
  const other = await pad.thread(linked.threadId);
  assert.equal(other.initial.pending, pending);
  other.send({
    kind: "command",
    generation: other.generation,
    key: "ok",
    turnId: "edit",
    action: { kind: "answer", requestId: pending, answer: { kind: "decision", allow: true } },
  });
  await other.until("entry", (e) => e.item.kind === "turnEnded");
  other.close();
  const read = { kind: "read", path: "example" } as const;
  const result = await tree(pad, red.id, read);
  assert.equal(result.kind, "read", JSON.stringify(result));
  assert.equal(atob(result.data), "only one");
  assert.deepEqual(await tree(mac, blue.id, read), { kind: "refused", reason: "missing" });
  assert.equal((await p.operator<{ revision: number }>("tree/status")).revision, 1);
});
