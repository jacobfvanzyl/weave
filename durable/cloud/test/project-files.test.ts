import { test } from "node:test";
import assert from "node:assert/strict";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";
import { sha } from "../replica/store.ts";
import { verifyArchive } from "../../scripts/tree-backup.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 60000 };
test(
  "signed Project pages reject replay, altered bodies and capabilities from other Projects",
  options,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await pair(p),
      b = await pair(p);
    const features = await a.catalog({ kind: "features" });
    assert.ok(features.kind === "features" && features.features.includes("projectFilesV1"));
    const create = async (name: string) => {
      const reply = await a.catalog({ kind: "createProject", key: name, name });
      assert.equal(reply.kind, "project");
      return reply.project.id;
    };
    const red = await create("red"),
      blue = await create("blue");
    const encode = (request: object, project = red) => JSON.stringify({ project, request });
    const send = (body: string, headers = a.projectHeaders(body)) =>
      fetch(p.origin + "/project/files", { method: "POST", body, headers, redirect: "error" });
    const rpc = async (request: object, project = red, device = a) => {
      const body = encode(request, project);
      const r = await send(body, device.projectHeaders(body));
      assert.equal(r.status, 200);
      return ((await r.json()) as { value: any }).value;
    };
    const head = { kind: "head" };
    const bytes = encode(head);
    const headers = a.projectHeaders(bytes);
    assert.equal((await send(encode(head, blue), headers)).status, 400);
    assert.equal((await send(bytes, headers)).status, 403);
    assert.equal((await send(bytes, a.downloadHeaders("note"))).status, 404);
    const base = await rpc(head);
    const operation = "import-" + sha("example");
    const path = "file.txt",
      text = "synthetic only";
    const put = { kind: "put", path, executable: false, data: btoa(text) };
    const page = { kind: "stage", base, previous: null, changes: [put], operation };
    assert.equal((await send(encode({ ...page, changes: [{ ...put, path: ".env" }] }))).status, 400);
    assert.equal((await send(encode({ ...page, changes: [{ ...put, kind: "copy" }] }))).status, 400);
    const { token } = await rpc(page);
    const publish = { kind: "publish", base, operation, token };
    assert.notEqual((await send(encode({ ...publish, base: await rpc(head, blue) }, blue))).status, 200);
    assert.equal(await rpc({ ...publish, kind: "proof" }), null);
    const outcome = await rpc(publish);
    assert.equal(outcome.kind, "published");
    await p.restart();
    assert.deepEqual(await rpc(publish, red, b), outcome);
    assert.deepEqual(await rpc({ ...publish, kind: "proof" }), outcome.head);
    assert.equal((await rpc(head, blue)).revision, 1);
    const browse = { kind: "browsePage", path: "", cursor: null, base: outcome.head };
    const directory = await rpc(browse);
    assert.equal(directory.next, null);
    assert.equal(directory.items[0].path, path);
    assert.equal(directory.items[0].id, sha(text));
    for (const bad of [
      { path: "../../outside" },
      { path: ".git" },
      { path: "dist/private" },
      { limit: 1000 },
      { staged: { operation, token } },
    ]) {
      assert.equal((await send(encode({ ...browse, ...bad }))).status, 400);
    }
    const read = {
      kind: "readFiles",
      base: outcome.head,
      requests: [{ path, id: sha(text), offset: 0, length: text.length }],
    };
    const files = await rpc(read, red, b);
    assert.equal(atob(files[0].data), text);
    const sync = {
      kind: "stage",
      operation: "sync-" + sha("remove"),
      base: outcome.head,
      previous: null,
      changes: [{ kind: "delete", path }],
    };
    const deletion = await rpc(sync);
    assert.equal(
      (await rpc({ kind: "publish", operation: sync.operation, base: sync.base, token: deletion.token }))
        .kind,
      "published",
    );
    const revoked = a.projectHeaders(bytes);
    await p.operator("devices/revoke", { deviceId: a.device.id });
    assert.equal((await send(bytes, revoked)).status, 403);
    assert.equal((await rpc(head, red, b)).revision, 3);
    const current = await rpc(head, red, b);
    const pack = {
      kind: "pack",
      base: current,
      operation: "sync-" + sha("packed"),
      index: 0,
      changes: [put],
    };
    const reject = async (req: object, project = red) => {
      const body = encode(req, project);
      return (await send(body, b.projectHeaders(body))).status;
    };
    for (const invalid of [
      { ...pack, index: 128 },
      { ...pack, operation },
      { ...pack, changes: [{ ...put, path: ".git/config" }] },
      { ...pack, changes: [{ ...put, path: "src/.env" }] },
      { ...pack, changes: [{ ...put, kind: "copy" }] },
      { ...pack, changes: Array.from({ length: 513 }, () => put) },
      { kind: "batch", calls: [pack] },
      { kind: "guard", paths: [path] },
      { kind: "progress", completedFiles: 1 },
    ])
      assert.equal(await reject(invalid), 400);
    const received = await rpc(pack, red, b);
    assert.match(received.pack, /^[0-9a-f]{64}$/);
    const digest = sha(JSON.stringify([["put", path, sha(text), text.length, false]]));
    const probe = { kind: "probePack", operation: pack.operation, base: current, index: 0, digest };
    assert.deepEqual(await rpc(probe, red, b), received);
    assert.equal((await rpc({ ...probe, digest: sha("other") }, red, b)).pack, null);
    const seal = { kind: "seal", operation: pack.operation, base: current, packs: [received.pack] };
    assert.notEqual(await reject({ ...seal, base: await rpc(head, blue, b) }, blue), 200);
    assert.notEqual(await reject({ ...seal, operation: "sync-" + sha("other") }), 200);
    const sealed = await rpc(seal, red, b);
    assert.match(sealed.root, /^[0-9a-f]{64}$/);
    assert.deepEqual(await rpc(head, red, b), current);
    const commit = { kind: "publish", operation: pack.operation, base: current, token: sealed.token };
    const accepted = await rpc(commit, red, b);
    assert.equal(accepted.kind, "published");
    await p.restart();
    assert.deepEqual(await rpc(commit, red, b), accepted);
    assert.deepEqual(await rpc({ ...commit, kind: "proof" }, red, b), accepted.head);
    const verified = { ...read, base: accepted.head };
    assert.deepEqual(await rpc({ ...verified, kind: "readPack" }, red, b), files);
    assert.deepEqual(await rpc(verified, red, b), files);
    assert.deepEqual(await rpc(read, red, b), files);
    assert.deepEqual(
      await verifyArchive((method, data) => p.operator(method, { ...data, project: red })),
      { tree: red, ...accepted.head },
    );
    assert.notEqual(await reject({ ...verified, kind: "readPack", base: current }), 200);
    assert.equal(
      await reject({ ...verified, kind: "readPack", requests: [{ ...read.requests[0], path: ".env" }] }),
      400,
    );
  },
);
