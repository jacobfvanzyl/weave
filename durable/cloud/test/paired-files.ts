import assert from "node:assert/strict";
import type { TreeAction, TreeResult } from "../../../protocol/thread/v2.ts";
import { pair } from "./client.ts";
import type { Pilot } from "./runtime.ts";

const encoded = (s: string) => Buffer.from(s).toString("base64");
export async function verifyPairedFiles(p: Pilot) {
  const a = await pair(p);
  const b = await pair(p);
  const access =
    (device: typeof a) =>
    async (action: TreeAction): Promise<TreeResult> => {
      const reply = await device.catalog({ kind: "tree", action });
      assert.equal(reply.kind, "tree");
      return reply.result;
    };
  const mac = access(a),
    tablet = access(b);
  const features = await b.catalog({ kind: "features" });
  assert.equal(features.kind, "features");
  assert.ok(features.features.includes("workingTreeV1"));
  const initial = await tablet({ kind: "list" });
  assert.equal(initial.kind, "list");
  const expected = initial.revision;
  const path = "work/one.md";
  const create = { kind: "write", key: "a-0", path, expected, data: encoded("version 1\n") } as const;
  for (const bad of [
    ".env",
    ".GIT/config",
    "a/node_modules/mod",
    "/.ssh/id",
    "a/../escape",
    "C:/file",
    "a\\b",
    ".env.prod",
    "private.PEM",
    "a/\ud800",
  ]) {
    assert.deepEqual(await mac({ ...create, path: bad }), { kind: "refused", reason: "forbidden" });
  }
  assert.deepEqual(await mac({ ...create, data: "dGV4dA" }), { kind: "refused", reason: "invalid" });
  assert.deepEqual(await tablet({ kind: "list", offset: 5 }), { kind: "refused", reason: "invalid" });
  assert.deepEqual(await tablet({ ...create, bucket: "different" } as TreeAction), {
    kind: "refused",
    reason: "invalid",
  });
  assert.deepEqual(await mac({ kind: "list" }), initial);

  const first = await mac(create);
  assert.equal(first.kind, "saved");
  assert.deepEqual(await tablet({ ...create, key: "copy", createOnly: true, expected: first.revision }), {
    kind: "refused",
    reason: "conflict",
  });
  await p.restart();
  assert.deepEqual(await tablet(create), first);
  assert.deepEqual(await tablet({ ...create, data: encoded("other bytes") }), {
    kind: "refused",
    reason: "conflict",
  });
  const folder = await tablet({ kind: "list", path: "work", revision: first.revision });
  assert.equal(folder.kind, "list");
  assert.deepEqual(folder.items, [{ kind: "file", path, size: 10, executable: false }]);
  assert.deepEqual(
    await tablet({ kind: "remove", path: "work", key: "rm-folder", expected: first.revision }),
    { kind: "refused", reason: "invalid" },
  );

  const change = { ...create, expected: first.revision };
  const race = await Promise.all([
    mac({ ...change, key: "a-1", data: encoded("one") }),
    tablet({ ...change, key: "b-1", data: encoded("two") }),
  ]);
  const winner = race.find((r) => r.kind === "saved");
  assert.ok(winner);
  assert.deepEqual(
    race.find((r) => r.kind === "refused"),
    { kind: "refused", reason: "conflict" },
  );
  assert.deepEqual(await mac(create), first);
  const original = await tablet({ kind: "read", path, revision: first.revision });
  assert.equal(original.kind, "read");
  assert.equal(original.data, create.data);
  const copy = await mac({ kind: "read", path });
  assert.equal(copy.kind, "read");
  assert.equal(copy.data, encoded(winner.key === "a-1" ? "one" : "two"));
  assert.equal(copy.revision, winner.revision);
  const rename = {
    kind: "rename",
    path,
    to: "work/two.txt",
    key: "move",
    expected: winner.revision,
  } as const;
  assert.deepEqual(await tablet({ ...rename, to: "other/.env" }), { kind: "refused", reason: "forbidden" });
  const moved = await tablet(rename);
  assert.equal(moved.kind, "saved");
  assert.equal(moved.path, rename.to);
  assert.deepEqual(await mac(rename), moved);
  assert.deepEqual(await mac({ kind: "read", path }), { kind: "refused", reason: "missing" });
  const empty = await mac({ ...create, key: "empty", path: rename.to, expected: moved.revision, data: "" });
  assert.equal(empty.kind, "saved");
  const read = await tablet({ kind: "read", path: rename.to });
  assert.equal(read.kind, "read");
  assert.equal(read.size, 0);
  const remove = { kind: "remove", key: "delete", path: rename.to, expected: empty.revision } as const;
  const removed = await tablet(remove);
  assert.equal(removed.kind, "saved");
  assert.deepEqual(await mac(remove), removed);
  await p.operator("devices/revoke", { deviceId: b.device.id });
  await assert.rejects(tablet({ kind: "read", path, revision: first.revision }));
  assert.deepEqual(await mac({ kind: "read", path, revision: first.revision }), original);
  assert.equal((await a.catalog({ kind: "list" })).kind, "list");
}
