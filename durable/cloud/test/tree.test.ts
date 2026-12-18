import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { verifyPairedFiles } from "./paired-files.ts";
import { withTree } from "./tree.ts";
import { pair } from "./client.ts";
import { development, profile } from "../checkout.ts";

const pandofs = process.env.WEAVE_TEST_PANDOFS;
const options = { skip: !pandofs, timeout: 35_000 };

test(
  "R2 contract recovers a lost commit reply, rejects stale bases, bad bytes and private paths",
  options,
  async (t) => {
    const { bucket } = await withTree(t);
    const dir = await mkdtemp(join(tmpdir(), "weave-recover-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const { contract } = await import(new URL("../../../pandofs/dist/cloud.test.mjs", import.meta.url).href);
    await contract(await bucket(), join(dir, "revisions.sqlite"));
  },
);

test("the PandoFS development profile excludes cloud and accidental opt-ins", () => {
  for (const origin of [
    "http://localhost:9898",
    "https://example.org",
    "http://127.0.0.1:80@example.org",
    "https://127.0.0.1:80",
  ]) {
    assert.equal(development(origin, profile), false);
  }
  assert.equal(development("http://127.0.0.1:9811"), false);
});

test(
  "native Pi edits a synthetic R2 tree once, after approval, across a Worker restart",
  options,
  async (t) => {
    const { p, usage, bucket } = await withTree(t);
    const owner = await pair(p),
      other = await pair(p);
    const id = await owner.create("files");
    const thread = await owner.thread(id);
    usage.reply = () => ({
      call_id: "edit",
      name: "weave_edit",
      arguments: JSON.stringify({ path: "notes", text: "files only\n" }),
    });
    await thread.submit("edit", "Make the change.");
    const decision = await thread.until("state", (s) => !!s.pending);
    assert.ok(decision.pending, JSON.stringify(thread.log).slice(-1100));
    // Plan access only accepts function declarations in namespaces or additional_tools.
    const firstRequest = usage.requests[0];
    assert.equal(firstRequest.tools?.length ?? 0, 0);
    const tools = firstRequest.input.flatMap((item) =>
      item.type === "additional_tools" ? (item.tools ?? []) : [],
    );
    assert.ok(tools.some((tool) => tool.name === "weave_edit" && tool.type === "function"));
    assert.ok(!tools.some((tool) => tool.name === "weave_shell"));
    const first = await (await bucket()).get("pfs-current-v1");
    assert.ok(first);
    const prior = await first.text();
    thread.close();
    usage.reply = () => "Saved.";
    await p.restart();
    const second = await other.thread(id);
    assert.equal(second.initial.pending, decision.pending);
    second.send({
      kind: "command",
      generation: second.generation,
      key: "confirm",
      turnId: "edit",
      action: { kind: "answer", requestId: decision.pending, answer: { kind: "decision", allow: true } },
    });
    await second.until("entry", (e) => e.item.kind === "turnEnded");
    const store = await bucket();
    const last = await (await store.get("pfs-current-v1"))?.text();
    assert.ok(last && last !== prior, JSON.stringify(second.log).slice(-1200));
    // PandoFS refuses symlink ancestors, including the macOS /var alias.
    const repository = await mkdtemp(join(await realpath(tmpdir()), "weave-stage-"));
    t.after(() => rm(repository, { recursive: true, force: true }));
    const list = await store.list();
    for (const { key } of list.objects) {
      assert.match(
        key,
        /^(pandofs\.dev|pfs-current-v1|pfs-operation-v1-[0-9a-f]{64}|v1\/sha256\/(blob|directory)\/[0-9a-f]{2}\/[0-9a-f]{62})$/,
      );
      const f = join(repository, key);
      await mkdir(dirname(f), { recursive: true });
      await writeFile(f, new Uint8Array(await (await store.get(key))!.arrayBuffer()));
    }
    const revisions = (...args: string[]) =>
      execFileSync(pandofs!, ["--json", "--unencrypted-dev", "revisions", repository, ...args], {
        encoding: "utf8",
      });
    revisions("verify");
    assert.match(revisions("trees"), /sample/);
    assert.equal(list.objects.filter(({ key }) => key.startsWith("pfs-operation-v1-")).length, 2);
    assert.equal(usage.rejected.length, 0);
    second.close();
  },
);

test(
  "paired devices share files without a Thread and preserve racing edits and exact receipts",
  options,
  async (t) => {
    const { p, usage } = await withTree(t, { signIn: false });
    await verifyPairedFiles(p);
    assert.equal(usage.requests.length, 0);
    assert.equal(usage.refresh, 0);
    assert.equal(usage.signIn, 0);
    assert.equal(usage.checks, 0);
    assert.deepEqual(usage.rejected, []);
  },
);
