import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";
import { githubFixture } from "./git-fixture.ts";

const binary = process.env.WEAVE_TEST_TREE_CLI;
const options = { skip: !binary || process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 180000 };

async function client(t: TestContext, p: Awaited<ReturnType<typeof privateTree>>) {
  assert.ok(binary && isAbsolute(binary));
  const dir = await mkdtemp(join(tmpdir(), "weave-project-cli-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { url, code } = await p.offer("Synthetic CLI");
  assert.match(url, /^ws:\/\/127\.0\.0\.1:\d+$/);
  const env = {
    HOME: dir,
    XDG_STATE_HOME: dir,
    WEAVE_DAEMON_DIR: join(dir, "no-host"),
    PATH: "/usr/bin:/bin",
  };
  async function cli(args: string[], failure?: RegExp) {
    const child = spawn(binary!, args, { env, cwd: dir, timeout: 60000 });
    const out: Buffer[] = [],
      err: Buffer[] = [];
    child.stdout.on("data", (b) => out.push(b));
    child.stderr.on("data", (b) => err.push(b));
    const result = new Promise<number | null>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
    child.stdin.end();
    const status = await result;
    const diagnostic = Buffer.concat(err).toString().replaceAll(code, "[pair]");
    assert.notEqual(status, null, diagnostic);
    if (failure) {
      assert.notEqual(status, 0);
      assert.match(diagnostic, failure);
    } else assert.equal(status, 0, diagnostic);
    return Buffer.concat(out);
  }
  const json = async (...args: string[]) => JSON.parse((await cli(args)).toString());
  await cli(["dispatcher", "connect", url, code, "--name", "Synthetic CLI", "--no-host"]);
  return { dir, env, cli, json };
}

test(
  "project imports review a working checkout, reject changed selections and recover exact receipts",
  options,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const { dir, env, json, cli } = await client(t, p);
    const tablet = await pair(p);
    const {
      project: { id },
    } = await json("projects", "create", "Selection");
    const { project: other } = await json("projects", "create", "Independent");
    const root = join(dir, "repo");
    await mkdir(root);
    const write = (name: string, contents: string | Buffer) => writeFile(join(root, name), contents);
    const git = (...args: string[]) =>
      execFileSync(
        "/usr/bin/git",
        [
          "-c",
          "user.email=fixture@example.invalid",
          "-c",
          "user.name=Fixture",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        {
          cwd: root,
          env: { ...env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "" },
        },
      )
        .toString()
        .trim();
    git("init", "-q", "-b", "review");
    await write(".gitignore", "ignored\n");
    await write("notes.md", "committed");
    await write(".env", "excluded");
    await write("gone", "deleted");
    git("add", ".");
    git("commit", "-qm", "test");
    await unlink(join(root, "gone"));
    await write("notes.md", "dirty");
    await write("ignored", "ignored file");
    await write("local", "untracked");
    await mkdir(join(root, "node_modules"));
    await write("node_modules/unused", "left behind");
    const large = randomBytes((9 << 20) + 17);
    await write("binary", large);
    await chmod(join(root, "binary"), 0o755);
    const args = ["projects", "import", id, root];
    const tracked = await json(...args);
    assert.deepEqual(
      tracked.files.map((f: any) => f.path),
      [".gitignore", "notes.md"],
    );
    assert.deepEqual(tracked.missing, ["gone"]);
    assert.deepEqual(tracked.untracked, ["binary", "local"]);
    for (const x of [".git", ".env", "ignored", "node_modules"]) assert.ok(tracked.ignored.includes(x));
    assert.equal(tracked.head, git("rev-parse", "HEAD"));
    const read = (path: string) => cli(["tree", "read", path, "--project", id]);
    const list = () => json("tree", "ls", "--project", id);
    const unchanged = await list();
    assert.equal(unchanged.items.length, 0);
    await write("notes.md", "changed");
    await cli([...args, "--approve", tracked.approval], /folder changed/i);
    await cli(
      ["projects", "import", other.id, root, "--approve", tracked.approval],
      /original device and Project/,
    );
    await cli([...args, "--include-untracked", "--approve", tracked.approval], /untracked selection/);
    args.push("--include-untracked");
    const before = await json(...args);
    assert.equal(before.additions, 4);
    const saved = await tablet.catalog({
      kind: "projectTree",
      project: id,
      action: {
        kind: "write",
        path: "notes.md",
        key: "save",
        data: btoa("tablet"),
        expected: unchanged.revision,
      },
    });
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    await cli([...args, "--approve", before.approval], /destination changed/i);
    assert.equal((await read("notes.md")).toString(), "tablet");
    const preview = await json(...args);
    assert.equal(preview.replacements, 1);
    assert.equal(preview.additions, 3);
    assert.equal(preview.files.find((f: any) => f.path === "binary").executable, true);
    const confirm = [...args, "--approve", preview.approval];
    const complete = await json(...confirm);
    assert.equal(complete.changes, 4);
    assert.deepEqual(await read("binary"), large);
    assert.equal((await read("notes.md")).toString(), "changed");
    assert.equal((await list()).items.length, 4);
    assert.equal(git("show", "HEAD:notes.md"), "committed");
    assert.equal(await readFile(join(root, ".env"), "utf8"), "excluded");
    const path = join(dir, "weave", "client", "imports", preview.approval + ".receipt");
    const pending = JSON.parse(await readFile(path, "utf8"));
    // Crash just after the service accepted publication, before saving its reply.
    await writeFile(path, JSON.stringify({ ...pending, published: null }));
    await write("notes.md", "subsequent local edit");
    const next = await tablet.catalog({
      kind: "projectTree",
      project: id,
      action: {
        kind: "write",
        path: "notes.md",
        key: "advance",
        data: btoa("newer"),
        expected: complete.published.revisionId,
      },
    });
    assert.ok(next.kind === "tree" && next.result.kind === "saved");
    await p.restart();
    assert.deepEqual(await json(...confirm), complete);
    assert.equal((await read("notes.md")).toString(), "newer");
    assert.equal((await json("tree", "ls", "--project", other.id)).items.length, 0);
    const plain = join(dir, "plain");
    await mkdir(plain);
    await writeFile(join(plain, "hello"), "hi");
    await writeFile(join(plain, ".ENV.test"), "never");
    await symlink(join(root, ".env"), join(plain, "unsafe"));
    const local = ["projects", "import", id, plain];
    await cli(local, /unsupported file or link/i);
    await unlink(join(plain, "unsafe"));
    await link(join(root, "notes.md"), join(plain, "alias"));
    await cli(local, /unsupported file or link/i);
    await unlink(join(plain, "alias"));
    const folder = await json(...local);
    assert.equal(folder.git, false);
    assert.equal(folder.files.length, 1);
    assert.equal(folder.kept.length, 4);
    await json(...local, "--approve", folder.approval);
    assert.equal((await read("hello")).toString(), "hi");
    assert.equal((await list()).items.length, 5);
  },
);

test(
  "paired CLI and machine catalog review GitHub, diff, commit and push through the real Worker",
  options,
  async (t) => {
    const fixture = githubFixture(t);
    fixture.state.private = true;
    const head = fixture.save({ "example.rs": "initial\n" });
    const p = await privateTree(t, fixture.setup);
    await p.operator("tree/initialize", bootstrap);
    const { json, cli } = await client(t, p);
    const {
      project: { id },
    } = await json("projects", "create", "Code");
    const command = ["projects", "git", id];
    const apply = (approval: string) => json(...command, "apply", approval);
    const view = (args: string[]) => json(...command, ...args);
    const args = ["projects", "github", id, fixture.repo];
    await cli(args, /denied/);
    const target = { project: id, repository: fixture.repo };
    await p.operator("github/authorize", { ...target, token: fixture.token, access: "write" });
    const source = await json(...args);
    assert.equal(source.review.target, head);
    assert.equal((await view(["review", source.review.approval])).review.intent, "github");
    await apply(source.review.approval);
    const status = await json("api", "call", "git.status", "--args", JSON.stringify({ project: id }));
    assert.equal(status.summary.changes, 0);
    const tablet = await pair(p);
    const edited = await tablet.catalog({
      kind: "projectTree",
      project: id,
      action: {
        kind: "write",
        path: "example.rs",
        key: "edit",
        expected: status.summary.base.revisionId,
        data: btoa("from tablet\n"),
      },
    });
    assert.ok(edited.kind === "tree" && edited.result.kind === "saved");
    assert.match((await view(["diff", "example.rs"])).patch, /\+from tablet/);
    const review = await view([
      "commit",
      "-m",
      "Local change",
      "--author",
      "Fixture",
      "--email",
      "author@example.invalid",
    ]);
    const receipt = await apply(review.review.approval);
    const push = await view(["push"]);
    assert.equal(push.review.target, receipt.head);
    assert.equal(fixture.tip(), head);
    assert.equal(fixture.state.uploads, 0);
    await apply(push.review.approval);
    assert.equal(fixture.tip(), receipt.head);
    assert.equal(fixture.text("show", "main:example.rs"), "from tablet");
    const next = await view(["branch", "from-cli"]);
    await apply(next.review.approval);
    assert.equal((await view([])).summary.branch.name, "from-cli");
    const back = await view(["switch", "main"]);
    await apply(back.review.approval);
    assert.equal((await view([])).summary.branch.name, "main");
  },
);
