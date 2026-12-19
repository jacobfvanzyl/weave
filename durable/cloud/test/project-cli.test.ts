import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { Response } from "miniflare";
import {
  chmod,
  copyFile,
  link,
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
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
    const listing = await json("projects", "list", "--json");
    assert.deepEqual(listing.map((entry: { id: string }) => entry.id).sort(), [id, other.id].sort());
    assert.equal((await json("projects", "show", "Selection", "--json")).id, id);
    assert.equal((await cli(["projects", "show", id])).toString().trim(), `Selection  ${id}  Working Tree`);
    await cli(["projects", "remove", id], /--host-locations/);
    await cli(["projects", "add", dir], /--host-locations/);
    await cli(["projects", "--host-locations", "list"], /No Project catalog/);
    assert.deepEqual(await json("projects", "list", "--json"), listing);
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

const syncOptions = { ...options, skip: options.skip || process.env.WEAVE_TEST_SYNC !== "1" };
type Pilot = Awaited<ReturnType<typeof privateTree>>;
async function folderClient(t: TestContext, p: Pilot, id?: string) {
  const c = await client(t, p);
  const project: string = id ?? (await c.json("projects", "create", "Attached")).project.id;
  const root = await realpath(c.dir).then((d) => join(d, "repo"));
  await mkdir(root);
  const base = ["projects", "sync", project];
  const sync = (...args: string[]) => c.json(...base, ...args);
  const active = async (...args: string[]) => (await sync(...args)).attachments[0];
  const reject = (args: string[], error: RegExp) => c.cli([...base, ...args], error);
  const preview = () => sync("preview", root, "--manual");
  const attach = async () => active("attach", (await preview()).approval);
  const write = (name: string, bytes: string | Buffer) => writeFile(join(root, name), bytes);
  const local = (name: string) => readFile(join(root, name), "utf8");
  const read = async (name: string) => (await c.cli(["tree", "read", name, "--project", project])).toString();
  return { ...c, project, root, active, sync, reject, preview, attach, write, local, read };
}

async function saveRemote(p: Pilot, id: string, path: string, text: string, expected: string) {
  const remote = await pair(p);
  const saved = await remote.catalog({
    kind: "projectTree",
    project: id,
    action: {
      kind: "write",
      path,
      key: "edit-" + randomBytes(6).toString("hex"),
      data: btoa(text),
      expected,
    },
  });
  assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
  return saved.result;
}

test(
  "attached folders sync large files, modes, disjoint edits, late saves and reconnect independent clients",
  syncOptions,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    const b = await folderClient(t, p, a.project);
    await a.write(".env", "never shared");
    const preview = await a.preview();
    assert.equal(preview.automatic, false);
    assert.equal(preview.excluded, 1);
    await b.reject(["attach", preview.approval], /preview.*folder/i);
    const first = await a.active("attach", preview.approval);
    assert.equal(first.attachment, preview.approval);
    assert.equal(first.snapshot.state, "clean");
    assert.equal(first.snapshot.files, 0);
    assert.ok((await stat(first.stateFolder)).isDirectory());
    assert.equal((await stat(first.stateFolder)).mode & 0o077, 0);
    const large = randomBytes((9 << 20) + 41);
    await mkdir(join(a.root, "src"));
    await a.write("src/story", "one");
    await a.write("large", large);
    await chmod(join(a.root, "large"), 0o700);
    const result = await a.active("retry");
    assert.equal(result.snapshot.state, "clean");
    assert.equal(result.snapshot.files, 2);
    assert.equal((await b.preview()).mode, "hydrate");
    const next = await b.attach();
    assert.equal(next.snapshot.state, "clean");
    assert.equal(await b.local("src/story"), "one");
    assert.deepEqual(await readFile(join(b.root, "large")), large);
    assert.ok((await stat(join(b.root, "large"))).mode & 0o100);
    await assert.rejects(b.local(".env"), { code: "ENOENT" });
    await a.write("src/first", "mac");
    await b.write("src/second", "other");
    await a.active("retry");
    const both = await b.active("retry");
    assert.equal(both.snapshot.state, "clean");
    assert.equal(await b.local("src/first"), "mac");
    await a.active("retry");
    assert.equal(await a.local("src/second"), "other");
    const stale = await open(join(a.root, "src/story"), "r+");
    try {
      await b.write("src/story", "remote save");
      await b.active("retry");
      assert.equal((await a.active("retry")).snapshot.state, "clean");
      assert.equal(await a.local("src/story"), "remote save");
      await stale.write("late file save", 0, "utf8");
      await stale.sync();
    } finally {
      await stale.close();
    }
    const blocked = await a.active("status");
    assert.equal(blocked.snapshot.state, "blocked");
    assert.equal(blocked.snapshot.blocked[0].path, "src/story");
    assert.equal(blocked.snapshot.blocked[0].slot, undefined);
    assert.equal((await a.active("retry")).snapshot.state, "blocked");
    await a.reject(["preserve", "a".repeat(64)], /changed/);
    const retained = await a.active("preserve", blocked.snapshot.blocked[0].id);
    assert.equal(await readFile(retained.rescued, "utf8"), "late file save");
    assert.equal(await a.local("src/story"), "remote save");
    assert.equal(retained.snapshot.state, "clean");
    assert.equal((await a.active("pause")).paused, true);
    await a.write("local", "saved offline");
    await unlink(join(b.root, "large"));
    await b.active("retry");
    await a.reject(["retry"], /Resume/);
    assert.equal((await a.active("attach", first.attachment)).paused, true);
    await p.restart();
    const resumed = await a.active("resume");
    assert.equal(resumed.paused, false);
    assert.equal(resumed.snapshot.state, "clean");
    assert.equal(await b.read("local"), "saved offline");
    await assert.rejects(a.local("large"), { code: "ENOENT" });
    const detached = await a.active("detach");
    assert.equal(detached.detached, true);
    await a.write("local", "after detach");
    assert.equal(await b.read("local"), "saved offline");
    assert.equal((await a.active("reattach", first.attachment)).snapshot.state, "clean");
    assert.equal(await b.read("local"), "after detach");
    assert.equal(await a.local(".env"), "never shared");
  },
);

test(
  "attached Git import matches its own receipt, excludes future ignored files and protects omitted untracked data",
  syncOptions,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    const git = (...args: string[]) =>
      execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: a.root,
        env: { ...a.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
      });
    git("init", "-q");
    await a.write(".gitignore", "*.local\ngen/\n");
    await a.write("story", "initial");
    git("add", "story", ".gitignore");
    await a.write("untracked", "owner only");
    await a.write(".env.local", "owner only");
    const args = ["projects", "import", a.project, a.root];
    const before = await a.json(...args);
    assert.deepEqual(before.untracked, ["untracked"]);
    const receipt = await a.json(...args, "--approve", before.approval);
    const earlier = await a.preview();
    assert.equal(earlier.mode, "match");
    await a.write("story", "newer");
    await a.reject(["attach", earlier.approval], /folder changed/i);
    await a.write("story", "initial");
    await saveRemote(p, a.project, "story", "from tablet", receipt.published.revisionId);
    await a.reject(["attach", earlier.approval], /advanced/);
    const preview = await a.preview();
    assert.deepEqual(preview.base, receipt.published);
    assert.equal(preview.head.revision, receipt.published.revision + 1);
    const first = await a.active("attach", preview.approval);
    assert.equal(first.snapshot.state, "clean");
    assert.deepEqual(first.snapshot.base, preview.head);
    assert.equal(await a.local("story"), "from tablet");
    await a.write("token.local", "ignored after attachment");
    await mkdir(join(a.root, "gen"));
    await a.write("gen/products", "ignored after attachment");
    await mkdir(join(a.root, "node_modules"));
    await a.write("node_modules/index", "build cache");
    await a.write("untracked", "still local");
    await a.write("from-mac", "new");
    await a.write("story", "second");
    assert.equal((await a.active("retry")).snapshot.state, "clean");
    assert.equal(await a.read("from-mac"), "new");
    assert.equal(await a.read("story"), "second");
    const ls = await a.json("tree", "ls", "--project", a.project);
    assert.deepEqual(
      ls.items.map((v: any) => v.path),
      [".gitignore", "from-mac", "story"],
    );
    await symlink("story", join(a.root, "link"));
    await a.reject(["retry"], /link|unsupported|regular|type/i);
    await unlink(join(a.root, "link"));
    await link(join(a.root, "story"), join(a.root, "hard-linked"));
    await a.reject(["retry"], /link|unsupported|regular|type/i);
    await unlink(join(a.root, "hard-linked"));
    await saveRemote(p, a.project, "untracked", "from tablet", ls.revision);
    await a.reject(["retry"], /private|local.only|excluded|protected|collision|policy|conflict/i);
    assert.equal(await a.local("untracked"), "still local");
    assert.equal(await a.read("untracked"), "from tablet");
    assert.equal(await a.local(".env.local"), "owner only");
    assert.equal(await a.local("token.local"), "ignored after attachment");
  },
);

test(
  "attached two-way conflicts fence stale choices and preserve offline edits, identities and deletions",
  syncOptions,
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    const b = await folderClient(t, p, a.project);
    await a.attach();
    await a.write("shared", "original");
    await a.active("retry");
    await b.attach();
    await a.write("shared", "a");
    await b.write("shared", "b");
    await b.active("retry");
    const marker = (await a.active("retry")).snapshot;
    assert.equal(marker.state, "conflict");
    const id = marker.conflicts[0].id;
    assert.equal(marker.conflicts[0].path, "shared");
    const comparison = await a.sync("compare", id);
    assert.equal(comparison.macText, "a");
    assert.equal(comparison.projectText, "b");
    assert.equal(await a.local("shared"), "a");
    assert.equal(await a.read("shared"), "b");
    await b.write("shared", "newer b");
    await b.active("retry");
    await a.reject(["compare", id], /changed/);
    await a.reject(["resolve", id, "local"], /stale|changed|conflict/i);
    assert.equal(await a.read("shared"), "newer b");
    const fresh = (await a.active("retry")).snapshot.conflicts[0];
    assert.notEqual(fresh.id, id);
    assert.equal((await a.active("resolve", fresh.id, "local")).snapshot.state, "clean");
    assert.equal(await b.read("shared"), "a");
    await b.active("retry");
    await unlink(join(a.root, "shared"));
    await b.write("shared", "kept");
    await b.active("retry");
    const deletion = (await a.active("retry")).snapshot.conflicts[0];
    assert.equal(deletion.local, null);
    assert.equal((await a.active("resolve", deletion.id, "remote")).snapshot.state, "clean");
    assert.equal(await a.local("shared"), "kept");
    await mkdir(join(a.root, "nested"));
    const next = (await a.json("projects", "create", "Nested")).project.id;
    await a.cli(["projects", "sync", next, "preview", join(a.root, "nested"), "--manual"], /overlap/);
    const other = join(a.dir, "moved");
    await rename(a.root, other);
    await mkdir(a.root);
    await a.reject(["retry"], /moved|replaced|changed/);
    await rm(a.root, { recursive: true });
    await rename(other, a.root);
    await a.active("retry");
    await a.write("shared", "not authorized");
    const devices = (await p.operator<{ devices: { id: string }[] }>("devices/list")).devices;
    for (const d of devices) await p.operator("devices/revoke", { deviceId: d.id });
    await a.reject(["retry"], /denied|pairing/i);
    const local = await a.active("status");
    assert.equal(local.snapshot.dirty, true);
    assert.match(local.error, /denied|pairing/i);
    assert.equal(await a.local("shared"), "not authorized");
    assert.equal((await a.active("detach")).detached, true);
    assert.equal(await a.local("shared"), "not authorized");
  },
);

for (const commit of [false, true]) {
  test(
    "attached publication recovers after a lost reply " +
      (commit ? "after" : "before") +
      " the reference advanced",
    syncOptions,
    async (t) => {
      const p = await privateTree(t, (cfg) => {
        const modules = cfg.manifest!.modules;
        modules["production.mjs"] = modules["pilot.mjs"];
        modules["pilot.mjs"] = {
          type: "esm",
          contents: `
    import {Tree as Production} from "./production.mjs";
    export {default,Authority,Compute,Dispatcher,ModelGrant} from "./production.mjs";
    export class Tree extends Production {
      constructor(ctx,env){super(ctx,env);this.flag=ctx.storage;}
      async commit(x){
        if(!x.operation.startsWith("sync-")||await this.flag.get("lost"))return super.commit(x);
        await this.flag.put("lost",true);
        if(${commit})await super.commit(x);
        throw Error("Test lost response");
      }
    }`,
        };
      });
      await p.operator("tree/initialize", bootstrap);
      const a = await folderClient(t, p);
      await a.attach();
      await a.write("story", "first attempt");
      await a.reject(["retry"], /confirm the transfer/);
      const pending = await a.active("status");
      assert.equal(pending.snapshot.pending, true);
      await a.reject(["detach"], /pending|outstanding|publish|settle|recovery/i);
      assert.equal((await a.active("status")).paused, true);
      await a.write("story", "saved after interruption");
      await p.restart();
      const recovered = await a.active("resume");
      assert.equal(recovered.snapshot.pending, false);
      assert.equal(recovered.snapshot.state, "dirty");
      assert.equal(await a.read("story"), "first attempt");
      assert.equal(await a.local("story"), "saved after interruption");
      const next = await a.active("retry");
      assert.equal(next.snapshot.state, "clean");
      assert.equal(next.snapshot.base.revision, 3);
      assert.equal(await a.read("story"), "saved after interruption");
    },
  );
}

test(
  "attached Mac login job works without the window and unloads on pause and detach",
  {
    ...syncOptions,
    skip: syncOptions.skip || process.platform !== "darwin" || process.env.WEAVE_TEST_LAUNCHD !== "1",
  },
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    // Both programs, the plist and the device live under the fixture HOME.
    // Register the exact random label only in this session. No service file
    // is installed in the logged-in person's real LaunchAgents directory.
    const directory = join(a.dir, ".local/bin");
    await mkdir(directory, { recursive: true });
    for (const [source, name] of [
      [binary!, "weave"],
      [join(dirname(binary!), "weave-sync-engine"), "weave-sync-engine"],
    ]) {
      await copyFile(source!, join(directory, name!));
      await chmod(join(directory, name!), 0o700);
    }
    const result = await a.sync("preview", a.root);
    assert.equal(result.automatic, true);
    assert.match(result.approval, /^[a-f0-9]{64}$/);
    const label = "com.veezee.weave.sync." + result.approval;
    const job = "gui/" + process.getuid!() + "/" + label;
    const loaded = () => spawnSync("/bin/launchctl", ["print", job], { stdio: "ignore" }).status === 0;
    assert.equal(loaded(), false);
    const path = join(a.dir, "Library/LaunchAgents", label + ".plist");
    const check = async (test: () => Promise<boolean>) => {
      await t.waitFor(async () => assert.ok(await test()), { interval: 750, timeout: 65000 });
    };
    try {
      const pair = await a.active("attach", result.approval);
      assert.equal(pair.automatic, true);
      assert.equal(loaded(), true);
      const plist = await readFile(path, "utf8");
      assert.match(plist, /StartInterval/);
      assert.ok(plist.includes(join(directory, "weave")) && !plist.includes(a.root));
      await a.write("from-editor", "after closing");
      await check(async () => {
        const state = await a.active("status", "--cached");
        return !state.running && state.snapshot?.base?.revision === 2;
      });
      assert.equal(await a.read("from-editor"), "after closing");
      // The first save can race RunAtLoad. A second one must cross an actual
      // StartInterval while both the writer and the original CLI are gone.
      await a.write("second", "only a timer can publish this");
      await check(async () => {
        const state = await a.active("status", "--cached");
        return !state.running && state.snapshot?.base?.revision === 3;
      });
      assert.equal(await a.read("second"), "only a timer can publish this");
      const paused = await a.active("pause");
      assert.equal(paused.paused, true);
      assert.equal(loaded(), false);
      await assert.rejects(stat(path), { code: "ENOENT" });
      const head = (await a.json("tree", "ls", "--project", a.project)).revision;
      await saveRemote(p, a.project, "from-editor", "from another device", head);
      assert.equal(await a.local("from-editor"), "after closing");
      await a.active("resume");
      assert.equal(loaded(), true);
      assert.equal(await a.local("from-editor"), "from another device");
      await check(async () => !(await a.active("status", "--cached")).running);
      assert.equal((await a.active("detach")).detached, true);
      await assert.rejects(stat(path), { code: "ENOENT" });
      assert.equal(loaded(), false);
    } finally {
      if (loaded()) execFileSync("/bin/launchctl", ["bootout", job], { stdio: "ignore" });
      assert.equal(loaded(), false);
    }
  },
);

for (const pause of [true, false]) {
  test(
    "attached stage in flight honors " +
      (pause ? "pause before publication" : "a new Git exclusion before publication"),
    syncOptions,
    async (t) => {
      const waiting = Promise.withResolvers<void>(),
        release = Promise.withResolvers<void>();
      const p = await privateTree(t, (cfg, dev) => {
        const modules = cfg.manifest!.modules;
        modules["production.mjs"] = modules["pilot.mjs"];
        modules["pilot.mjs"] = {
          type: "esm",
          contents: `
        import {Tree as Production} from "./production.mjs";
        export {default,Authority,Compute,Dispatcher,ModelGrant} from "./production.mjs";
        export class Tree extends Production{
          async stage(page){
            const result=await super.stage(page);
            if(page.operation.startsWith("sync-"))await fetch("https://delay.invalid/staged");
            return result;
          }
        }`,
        };
        dev.outboundService = {
          type: "fetcher",
          async handler(req) {
            assert.equal(req.url, "https://delay.invalid/staged");
            waiting.resolve();
            await release.promise;
            return new Response(null, { status: 204 });
          },
        };
      });
      await p.operator("tree/initialize", bootstrap);
      const a = await folderClient(t, p);
      if (!pause)
        execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "init", "-q"], {
          cwd: a.root,
          env: { ...a.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        });
      const pair = await a.attach();
      await a.write("after-scan", "not yet visible");
      const transfer = a.reject(["retry"], pause ? /paused/ : /Git excludes/);
      let stop: Promise<any> | undefined;
      try {
        await Promise.race([
          waiting.promise,
          transfer.then(() => {
            throw Error("upload ended before reaching stage");
          }),
        ]);
        if (pause) {
          stop = a.active("pause");
          const file = join(a.dir, "weave/client/project-sync", pair.attachment + ".pause");
          await t.waitFor(() => stat(file), { timeout: 5000, interval: 20 });
        } else {
          await a.write(".git/info/exclude", "after-scan\n");
        }
      } finally {
        release.resolve();
      }
      await transfer;
      if (stop) assert.equal((await stop).paused, true);
      assert.equal((await a.json("tree", "ls", "--project", a.project)).items.length, 0);
      if (!pause) {
        await a.reject(["retry"], /overlap|local|private|exclu/i);
        await a.write(".git/info/exclude", "");
      }
      const done = await a.active(pause ? "resume" : "retry");
      assert.equal(done.snapshot.state, "clean");
      assert.equal(await a.read("after-scan"), "not yet visible");
    },
  );
}

test(
  "attached import spans three manifest pages and reconciles an offline edit after restart",
  { ...syncOptions, timeout: 240000 },
  async (t) => {
    const p = await privateTree(t);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    const src = "src";
    const count = 1030;
    await mkdir(join(a.root, src));
    const name = (i: number) => src + "/" + String(i).padStart(4, "0") + ".ts";
    for (let i = 0; i < count; i += 40) {
      await Promise.all(
        Array.from({ length: Math.min(count - i, 40) }, (_, j) =>
          a.write(name(i + j), "export const id = " + (i + j) + ";\n"),
        ),
      );
    }
    const large = randomBytes((9 << 20) + 31);
    await a.write("asset.bin", large);
    await a.write(".env", "must remain private");
    const base = ["projects", "import", a.project, a.root];
    const review = await a.json(...base);
    assert.equal(review.additions, count + 1);
    assert.ok(review.ignored.includes(".env"));
    const result = await a.json(...base, "--approve", review.approval);
    await saveRemote(p, a.project, name(count - 1), "edited on the tablet", result.published.revisionId);
    await p.restart();
    const preview = await a.preview();
    assert.equal(preview.base.revision, result.published.revision);
    assert.equal(preview.head.revision, result.published.revision + 1);
    const active = await a.active("attach", preview.approval);
    assert.equal(active.snapshot.state, "clean");
    assert.equal(active.snapshot.files, count + 1);
    assert.equal(await a.local(name(count - 1)), "edited on the tablet");
    await a.write(name(513), "edited offline");
    await unlink(join(a.root, name(3)));
    await p.restart();
    assert.equal((await a.active("retry")).snapshot.state, "clean");
    const b = await folderClient(t, p, a.project);
    const peer = await b.attach();
    assert.equal(peer.snapshot.state, "clean");
    assert.equal(peer.snapshot.files, count);
    assert.equal(await b.local(name(513)), "edited offline");
    assert.equal(await b.local(name(count - 1)), "edited on the tablet");
    await assert.rejects(b.local(name(3)), { code: "ENOENT" });
    await assert.rejects(b.local(".env"), { code: "ENOENT" });
    assert.deepEqual(await readFile(join(b.root, "asset.bin")), large);
  },
);

test(
  "attached checkout links a GitHub baseline, shares a tablet edit, pushes on approval and pulls back into the Mac",
  syncOptions,
  async (t) => {
    const fixture = githubFixture(t);
    fixture.state.private = true;
    const original = fixture.save({ "story.md": "baseline\n", ".gitignore": "*.private\n" });
    const p = await privateTree(t, fixture.setup);
    await p.operator("tree/initialize", bootstrap);
    const a = await folderClient(t, p);
    const git = (...args: string[]) =>
      execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", ...args], {
        cwd: a.root,
        env: { ...a.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_ALLOW_PROTOCOL: "" },
      })
        .toString()
        .trim();
    git("init", "-q", "-b", "laptop");
    await a.write("story.md", "baseline\n");
    await a.write(".gitignore", "*.private\n");
    git("add", "story.md", ".gitignore");
    const index = git("write-tree");
    await a.write("story.md", "unsaved on Mac\n");
    await a.write("secrets.private", "never upload");
    const folder = ["projects", "import", a.project, a.root];
    const review = await a.json(...folder);
    const imported = await a.json(...folder, "--approve", review.approval);
    const active = await a.attach();
    assert.equal(active.snapshot.state, "clean");
    const scope = { project: a.project, repository: fixture.repo };
    await p.operator("github/authorize", { ...scope, token: fixture.token, access: "write" });
    const branch = (...args: string[]) => a.json("projects", "git", a.project, ...args);
    const apply = (review: { review: { approval: string } }) => branch("apply", review.review.approval);
    const base = await a.json("projects", "github", a.project, fixture.repo, "--keep-local");
    assert.equal(base.review.target, original);
    await apply(base);
    const { summary } = await branch("status");
    assert.equal(summary.changes, 1);
    assert.equal(summary.base.revisionId, imported.published.revisionId);
    assert.match((await branch("diff", "story.md")).patch, /\+unsaved on Mac/);
    await saveRemote(p, a.project, "tablet.md", "tablet\n", summary.base.revisionId);
    await a.write("mac.md", "mac\n");
    await a.write("later.private", "also local");
    await p.restart();
    assert.equal((await a.active("retry")).snapshot.state, "clean");
    assert.equal(await a.local("tablet.md"), "tablet\n");
    const local = await apply(
      await branch("commit", "-m", "Joint edit", "--author", "Fixture", "--email", "author@example.invalid"),
    );
    assert.equal(fixture.state.uploads, 0);
    const push = await branch("push");
    await p.restart();
    assert.equal(fixture.tip(), original);
    assert.equal(fixture.state.uploads, 0);
    await apply(push);
    assert.equal(fixture.tip(), local.head);
    assert.equal(fixture.text("show", "main:story.md"), "unsaved on Mac");
    assert.deepEqual(fixture.text("ls-tree", "--name-only", "main").split("\n"), [
      ".gitignore",
      "mac.md",
      "story.md",
      "tablet.md",
    ]);
    const next = fixture.save({ "story.md": "from origin\n", "mac.md": null });
    assert.equal((await apply(await branch("pull"))).head, next);
    assert.equal((await a.active("retry")).snapshot.state, "clean");
    assert.equal(await a.local("story.md"), "from origin\n");
    await assert.rejects(a.local("mac.md"), { code: "ENOENT" });
    assert.equal(await a.local("later.private"), "also local");
    assert.equal(git("write-tree"), index);
    assert.equal(git("symbolic-ref", "--short", "HEAD"), "laptop");
    assert.equal((await branch("status")).summary.changes, 0);
    assert.equal((await a.active("detach")).detached, true);
  },
);
