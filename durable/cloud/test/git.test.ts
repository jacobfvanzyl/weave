import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { sha } from "../replica/store.ts";
import { gitFixture } from "./git-fixture.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 180000 };
const author = { author: "Fixture", email: "owner@example.invalid", message: "A local edit" };

test(
  "one approved GitHub archive preserves private names remotely, executable bits and real Git object IDs",
  options,
  async (t) => {
    const f = await gitFixture(t);
    const big = randomBytes((9 << 20) + 19);
    const head = f.save(
      {
        ...Object.fromEntries(Array.from({ length: 115 }, (_, i) => ["src/file-" + i, "content-" + i])),
        big: big,
        script: "one\n",
        index: "regular",
        ".env": "excluded",
        "sub/build/output": "local only",
        link: "script",
      },
      "main",
      ["script"],
      ["link"],
    );
    const other = await f.create("Other");
    const x = await f.git({ kind: "github", repository: f.repo });
    assert.equal(x.kind, "review", JSON.stringify(x).slice(0, 200));
    assert.equal(f.state.archives, 0);
    assert.equal(f.state.blobReads, 0);
    assert.equal(x.review.additions, 118);
    assert.equal(x.review.excluded, 3);
    assert.ok(x.next);
    const more = await f.git({ kind: "review", approval: x.review.approval, offset: x.next });
    assert.equal(more.kind, "review");
    assert.equal(more.next, null);
    assert.equal((await f.git({ kind: "apply", approval: x.review.approval }, other)).kind, "refused");
    assert.equal((await f.git({ kind: "apply", approval: x.review.approval })).kind, "progress");
    await f.p.restart();
    assert.equal((await f.done(x)).head, head);
    assert.equal(f.state.archives, 1);
    assert.equal(f.state.blobReads, 0);
    assert.equal((await f.status()).summary.changes, 0);
    const large = await fetch(f.p.origin + "/tree/file", {
      headers: f.mac.downloadHeaders("big", undefined, undefined, undefined, f.id),
    });
    assert.deepEqual(Buffer.from(await large.arrayBuffer()), big);
    assert.equal(await f.read("script"), "one\n");
    const list = await f.files({ kind: "list" });
    assert.equal(list.kind, "list");
    assert.ok(!list.items.some((i) => i.path === ".env" || i.path === "link"));
    const revision = await f.write("script", "two\n");
    const diff = await f.git({ kind: "diff", path: "script", revision, head });
    assert.equal(diff.kind, "diff");
    assert.match(diff.patch, /\+two/);
    f.state.offline = true;
    const commit = await f.done(await f.git({ kind: "commit", ...author, revision }));
    assert.equal((await f.status()).summary.ahead, 1);
    f.state.offline = false;
    assert.equal((await f.git({ kind: "push", revision })).kind, "refused");
    assert.equal(f.tip(), head);
    await f.grant("write");
    const push = await f.git({ kind: "push", revision });
    assert.equal(push.kind, "review", JSON.stringify(push));
    assert.equal(push.review.target, commit.head);
    assert.equal(push.review.current, head);
    assert.equal(f.state.uploads, 0);
    f.state.loseUpdate = true;
    const published = await f.done(push);
    assert.equal(f.tip(), published.head);
    assert.equal(f.state.refWrites, 1);
    assert.equal(f.text("show", "main:.env"), "excluded");
    assert.equal(f.text("show", "main:script"), "two");
    assert.match(f.text("ls-tree", "main", "script"), /^100755/);
    assert.equal((await f.status()).summary.ahead, 0);
  },
);

test(
  "link a dirty checkout without replacing local files, then preserve both branches on switch and pull",
  options,
  async (t) => {
    const f = await gitFixture(t);
    const head = f.save({ "src/main": "committed", obsolete: "old" });
    const revision = await f.write("src/main", "local edit");
    const result = await f.done(await f.git({ kind: "github", repository: f.repo, keepLocal: true }));
    assert.equal(result.base.revisionId, revision);
    assert.equal(await f.read("src/main"), "local edit");
    const view = await f.status();
    assert.equal(view.summary.changes, 2);
    const diff = await f.git({ kind: "diff", path: "src/main", head, revision });
    assert.equal(diff.kind, "diff");
    assert.match(diff.patch, /-committed/);
    assert.equal((await f.git({ kind: "pull", revision })).kind, "refused");
    await f.done(await f.git({ kind: "branch", name: "demo/one", revision }));
    const commit = await f.done(await f.git({ kind: "commit", revision, ...author }));
    const switched = await f.done(await f.git({ kind: "switch", revision, name: "main" }));
    assert.equal(await f.read("src/main"), "committed");
    assert.equal(await f.read("obsolete"), "old");
    const next = f.save({ "src/main": "remote edit", obsolete: null, fresh: "added" });
    const pull = await f.git({ kind: "pull", revision: switched.base.revisionId });
    assert.equal((await f.done(pull)).head, next);
    assert.equal(await f.read("src/main"), "remote edit");
    assert.equal(await f.read("fresh"), "added");
    const local = await f.done(
      await f.git({ kind: "switch", name: "demo/one", revision: (await f.status()).summary.base.revisionId }),
    );
    assert.equal(local.head, commit.head);
    assert.equal(await f.read("src/main"), "local edit");
    assert.equal((await f.status()).summary.changes, 0);
    await f.grant("write");
    await f.done(await f.git({ kind: "push", revision: local.base.revisionId }));
    assert.equal(f.tip("demo/one"), commit.head);
    assert.equal(f.tip(), next);
  },
);

test(
  "scoped GitHub grants reject changed accounts, stale tips, revocation, unsafe names and mismatched contents",
  options,
  async (t) => {
    const f = await gitFixture(t);
    f.state.private = true;
    f.save({ a: "v1" });
    for (const repository of [
      "test/elsewhere",
      "https://user:pass@github.com/test/fixtures",
      "test/..",
      "test/%2e%2e",
    ]) {
      if (repository === "test/elsewhere") continue;
      assert.equal((await f.git({ kind: "github", repository })).kind, "refused");
    }
    assert.equal(f.state.calls, 0);
    const request = { kind: "github" as const, repository: f.repo };
    assert.equal((await f.git(request)).kind, "refused");
    await f.grant();
    const other = await f.create("NoGrant");
    assert.equal((await f.git(request, other)).kind, "refused");
    assert.equal((await f.git({ ...request, repository: "someone/else" })).kind, "refused");
    f.state.truncated = true;
    assert.equal((await f.git(request)).kind, "refused");
    f.state.truncated = false;
    const old = await f.git(request);
    assert.equal(old.kind, "review");
    await f.p.operator("github/revoke", { project: f.id, repository: f.repo });
    assert.equal((await f.apply(old.review.approval)).kind, "refused");
    await f.grant();
    f.state.repoId++;
    assert.equal((await f.git(request)).kind, "refused");
    f.state.repoId--;
    const proposal = await f.git(request);
    assert.equal(proposal.kind, "review");
    f.save({ a: "v2" });
    assert.equal((await f.apply(proposal.review.approval)).kind, "refused");
    assert.equal((await f.git({ kind: "abandon", approval: proposal.review.approval })).kind, "abandoned");
    const review = await f.git(request);
    assert.equal(review.kind, "review");
    f.state.blobMismatch = true;
    assert.equal((await f.apply(review.review.approval)).kind, "refused");
    assert.equal((await f.status()).summary.base.revision, 1);
    f.state.blobMismatch = false;
    await f.done(review);
    assert.equal(await f.read("a"), "v2");
    const revision = await f.write("a", "v3");
    await f.done(await f.git({ kind: "commit", revision, ...author }));
    assert.equal((await f.git({ kind: "push", revision })).kind, "refused");
    await f.grant("write");
    const push = await f.git({ kind: "push", revision });
    assert.equal(push.kind, "review");
    f.state.mutateBeforeUpdate = true;
    assert.equal((await f.apply(push.review.approval)).kind, "refused");
    assert.equal(f.state.refWrites, 0);
    assert.equal(f.text("show", "main:race"), "concurrent");
    assert.equal(await f.read("a"), "v3");
  },
);

test(
  "cancel a stale approval after staging, check redirected downloads and revoke only one grant",
  options,
  async (t) => {
    const f = await gitFixture(t);
    f.save(Object.fromEntries(Array.from({ length: 25 }, (_, i) => ["file-" + i, String(i)])));
    f.state.private = true;
    await f.grant();
    const op = { kind: "github" as const, repository: f.repo };
    const input = await f.git(op);
    assert.equal(input.kind, "review");
    f.state.redirect = true;
    const reply = await f.apply(input.review.approval);
    assert.equal(reply.kind, "refused");
    assert.equal(f.state.archives, 0);
    f.state.redirect = false;
    const continued = await f.git({ kind: "apply", approval: input.review.approval });
    assert.equal(continued.kind, "progress");
    const next = await f.write("never replace", "preserve");
    assert.equal((await f.apply(input.review.approval)).kind, "refused");
    assert.equal((await f.status()).summary.base.revisionId, next);
    assert.equal((await f.git({ kind: "abandon", approval: input.review.approval })).kind, "abandoned");
    const again = await f.git(op);
    assert.equal(again.kind, "review");
    assert.equal(again.review.kept, 1);
    const live = await f.git({ kind: "apply", approval: again.review.approval });
    assert.equal(live.kind, "progress");
    await f.p.operator("github/revoke", { project: f.id, repository: f.repo });
    assert.equal((await f.apply(again.review.approval)).kind, "refused");
    assert.equal(await f.read("never replace"), "preserve");
    await f.p.restart();
    assert.equal((await f.status()).summary.pending, again.review.approval);
    assert.equal((await f.git({ kind: "abandon", approval: again.review.approval })).kind, "abandoned");
    assert.equal((await f.status()).summary.base.revisionId, next);
  },
);

test(
  "offline local history and repeated review never publish to an unlinked repository",
  options,
  async (t) => {
    const f = await gitFixture(t);
    const revision = await f.write("local", "before");
    f.state.offline = true;
    const c = await f.git({ kind: "commit", revision, ...author });
    assert.equal(c.kind, "review");
    const newer = await f.write("local", "after");
    assert.equal((await f.apply(c.review.approval)).kind, "refused");
    const head = await f.done(await f.git({ kind: "commit", revision: newer, ...author }));
    assert.match(head.head ?? "", /^[a-f0-9]{40}$/);
    await f.p.restart();
    assert.equal((await f.status()).summary.changes, 0);
    assert.equal((await f.git({ kind: "push", revision: newer })).kind, "refused");
    assert.equal(f.state.calls, 0);
  },
);

test(
  "multi-page commit includes each reviewed change, even a later deletion, and survives an interrupted push",
  options,
  async (t) => {
    const f = await gitFixture(t);
    const original = f.save({ run: "exec" }, "main", ["run"]);
    await f.grant("write");
    await f.done(await f.git({ kind: "github", repository: f.repo }));
    const id = f.id,
      mac = f.mac;
    const rpc = async (request: object) => {
      const body = JSON.stringify({ project: id, request });
      const response = await fetch(f.p.origin + "/project/files", {
        method: "POST",
        headers: mac.projectHeaders(body),
        body,
      });
      assert.equal(response.status, 200);
      return ((await response.json()) as { value: any }).value;
    };
    const operation = "import-" + "1".repeat(64);
    const base = await rpc({ kind: "head" });
    const large = randomBytes((4 << 20) + 500);
    const parts = [];
    for (let index = 0; index < 2; index++) {
      const part = await rpc({
        kind: "part",
        path: "wide",
        operation,
        base,
        index,
        data: large.subarray(index * (4 << 20), (index + 1) * (4 << 20)).toString("base64"),
      });
      parts.push(part.part);
    }
    const { token: previous } = await rpc({
      kind: "stage",
      operation,
      base,
      previous: null,
      changes: Array.from({ length: 9 }, (_, i) => ({
        kind: "put",
        path: "new" + i,
        data: btoa("sample" + i),
        executable: false,
      })),
    });
    const { token } = await rpc({
      kind: "stage",
      operation,
      base,
      previous,
      changes: [
        { kind: "parts", path: "wide", size: large.length, id: sha(large), parts, executable: false },
      ],
    });
    const outcome = await rpc({ kind: "publish", operation, base, token });
    const step = await f.git({ kind: "commit", revision: outcome.head.revisionId, ...author });
    assert.equal(step.kind, "review");
    const preparing = await f.git({ kind: "apply", approval: step.review.approval });
    assert.equal(preparing.kind, "progress");
    await f.p.restart();
    const saved = await f.done(step);
    const removed = await f.files({
      kind: "remove",
      key: "delete",
      path: "new1",
      expected: saved.base.revisionId,
    });
    assert.equal(removed.kind, "saved");
    const next = await f.done(await f.git({ kind: "commit", revision: removed.revision, ...author }));
    const proposal = await f.git({ kind: "push", revision: removed.revision });
    assert.equal(proposal.kind, "review");
    assert.equal(proposal.review.commits, 2);
    assert.equal(proposal.entries.filter((c) => c.path === "new1").length, 2);
    assert.equal((await f.git({ kind: "apply", approval: proposal.review.approval })).kind, "progress");
    await f.p.restart();
    assert.equal(f.tip(), original);
    const published = await f.done(proposal);
    assert.equal(published.head, next.head);
    assert.equal(f.tip(), next.head);
    assert.deepEqual(f.gitBytes(["show", "main:wide"]), large);
    assert.equal(f.text("show", "main^:new1"), "sample1");
  },
);

test(
  "a local-only main can link to GitHub without losing its tip or replacing working edits",
  options,
  async (t) => {
    const f = await gitFixture(t);
    const original = f.save({ story: "remote" });
    const revision = await f.write("story", "unpublished");
    const local = await f.done(await f.git({ kind: "commit", revision, ...author }));
    await f.write("story", "dirty");
    const request = { kind: "github" as const, repository: f.repo };
    assert.equal((await f.git(request)).kind, "refused");
    const preview = await f.git({ ...request, keepLocal: true });
    assert.equal(preview.kind, "review");
    assert.match(preview.review.message, /Retain the previous/);
    assert.equal((await f.done(preview)).head, original);
    assert.equal(await f.read("story"), "dirty");
    const { summary } = await f.status();
    assert.ok(summary.branches.some((b) => b.name.startsWith("local-") && b.head === local.head));
    assert.equal(summary.changes, 1);
    assert.equal(f.tip(), original);
  },
);
