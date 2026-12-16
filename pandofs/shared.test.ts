// Run via shared.py. The entire repository and every edit are synthetic.
import assert from "node:assert/strict";
import { once } from "node:events";
import type { Service } from "../durable/native/types.ts";
import { host, nativeComputer, until } from "./host-fixture.ts";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { RevisionId } from "@pandofs/contracts/sdk";
import { git } from "./git.ts";
import {
  commands,
  HostProvider,
  nativeFiles,
  PandoReplica,
  PermanentAttachments,
  TreeCatalog,
  WorkingTree,
} from "./index.ts";

const [moto, temp, linux] = process.argv.slice(2);
const root = realpathSync(temp);
const mode = "--unencrypted-dev";
const repository = { moto, bucket: "weave-shared" };
const binary = resolve("target/debug/weave-replica");
const options = { mode, repository, binary: resolve("target/debug/weave-import") } as const;
const project = "shared";
const backend = resolve("target/debug/examples/tree_backend");
const control = (name: string, active = true) =>
  active ? writeFileSync(root + "/" + name, "") : unlinkSync(root + "/" + name);

async function peer(t: TestContext, tree: string) {
  // One SSH session owns the reverse tunnel and the temporary directory.
  // Transfer only the executable fixtures, never a checkout or user environment.
  const start = `import base64, json, subprocess, sys, tempfile
from pathlib import Path
with tempfile.TemporaryDirectory(prefix="weave-wve293-") as root:
    config=json.loads(sys.stdin.buffer.readline())
    for name in ["peer.mjs","weave-replica","weave-import"]:
        file=Path(root,name)
        file.write_bytes(base64.b64decode(config[name],validate=True))
        file.chmod(0o700)
    sys.exit(subprocess.call(["node","peer.mjs",config["address"],config["project"]],cwd=root,timeout=180))`;
  const ssh = spawn("ssh", [
    "-oBatchMode=yes",
    "-oExitOnForwardFailure=yes",
    "-R",
    "127.0.0.1:0:" + moto,
    "homelab",
    "python3 -c '" + start + "'",
  ]);
  const closed = new Promise<number | null>((finish) => ssh.once("close", finish));
  ssh.stdin.on("error", () => {});
  t.after(async () => {
    ssh.stdin.end();
    await closed;
  });
  const messages = createInterface({ input: ssh.stdout })[Symbol.asyncIterator]();
  const errors = createInterface({ input: ssh.stderr });
  const hello = await errors[Symbol.asyncIterator]().next();
  const port = /Allocated port (\d+)/.exec(hello.value ?? "")?.[1];
  assert.ok(port, "No loopback SSH forward");
  errors.on("line", (line) => console.error(line));
  ssh.stdin.write(
    JSON.stringify({
      address: "127.0.0.1:" + port,
      project,
      "weave-import": readFileSync(resolve(linux, "../weave-import"), "base64"),
      "weave-replica": readFileSync(linux, "base64"),
      "peer.mjs": readFileSync("dist/peer.mjs", "base64"),
    }) + "\n",
  );
  assert.equal((await messages.next()).value, tree);
  return async (action: "reply" | "finish", revision: RevisionId) => {
    ssh.stdin.write(JSON.stringify({ action, revision }) + "\n");
    assert.equal((await messages.next()).value, action === "reply" ? "restarted" : "detached");
    if (action === "finish") {
      ssh.stdin.end();
      assert.equal(await closed, 0);
    }
  };
}

test("shared authority survives interrupted transfer, lost publication, disconnection and loss of the source", async (t) => {
  const db = new DatabaseSync(root + "/authority.db");
  const catalog = new TreeCatalog(db, options);
  const service = catalog.serve(backend);
  const privateDirectory = root + "/owner";
  mkdirSync(privateDirectory, { mode: 0o700 });
  const open = () => new PermanentAttachments({ mode, repository, binary, privateDirectory });
  let owner = open();
  t.after(async () => {
    await owner.close();
    await service.close();
    db.close();
  });
  const directory = root + "/original";
  mkdirSync(directory);
  writeFileSync(directory + "/source", "initial");
  writeFileSync(directory + "/untouched", Buffer.alloc(1024 * 1024, 12));
  await git(directory, "init", "--quiet", "--template=", "-b", "main");
  await git(directory, "add", ".");
  await git(
    directory,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=fixture@example.invalid",
    "commit",
    "-qm",
    "fixture",
  );
  const original = (await git(directory, "rev-parse", "HEAD")).trim();
  writeFileSync(directory + "/source", "uncommitted");
  const { approval, tree } = await catalog.preview({
    project,
    role: "default",
    source: { kind: "git", repository: directory, ref: "refs/heads/main" },
  });
  const approve = () => catalog.approve(project, tree, approval);
  control("interrupt");
  await assert.rejects(approve(), /incomplete/);
  assert.deepEqual(catalog.pending(project), [tree]);
  assert.equal(catalog.list(project).length, 0);
  control("interrupt", false);
  await approve();
  rmSync(directory, { recursive: true });
  control("lose");
  const entry = await catalog.publish(project, tree);
  assert.equal(entry.provenance.kind === "git" && entry.provenance.commit, original);
  assert.equal(existsSync(root + "/lose"), false);
  assert.deepEqual(await catalog.publish(project, tree), entry);
  const access = await service.issue(project, tree, {
    prefix: "",
    writable: true,
    expiresAt: Date.now() + 180000,
  });
  const files = new WorkingTree(access.client, db);
  assert.equal(await files.head(), 1);
  const machine = await owner.attach(tree, root + "/mac");
  const remote = linux ? await peer(t, tree) : undefined;
  await owner.pause(machine.id);
  control("offline");
  mkdirSync(machine.directory + "/.git");
  writeFileSync(machine.directory + "/.git/config", "machine-only-wve293-mac-git");
  writeFileSync(machine.directory + "/.env", "machine-only-wve293-mac-env");
  mkdirSync(machine.directory + "/target");
  writeFileSync(machine.directory + "/target/compiled", "machine-only-wve293-mac-build");
  writeFileSync(machine.directory + "/from-mac", "mac");
  const local = await owner.sync(machine.id);
  assert.equal(local.failed, true);
  assert.equal(local.pending, 1);
  await assert.rejects(owner.detach(machine.id), /Unverified/);
  await owner.close();
  control("offline", false);
  const { open: openThread }: typeof import("../durable/test/native-client.ts") = await import(
    new URL("../../durable/test/native-client.ts", import.meta.url).href
  );
  const native = nativeFiles((id) => (id === tree ? { id: access.id, files, writable: true } : undefined));
  let compute: Service | undefined;
  const thread = await openThread(t, () => ({
    files: native,
    session: (id) => (id === "build" ? { tree, compute: "fixture" } : null),
    compute,
  }));
  await thread.thread.grantTree(tree);
  const approveTool = async (turn: string, n: number) => {
    const { approvalId } = await thread.wait("toolProposed", n);
    assert.ok(approvalId);
    await thread.command("allow-" + turn, turn, {
      kind: "answer",
      requestId: approvalId,
      answer: { kind: "decision", allow: true },
    });
    await thread.wait("turnEnded", n);
  };
  await thread.submit("edit", "edit Pi");
  await approveTool("edit", 1);
  assert.equal(await files.head(), 2);
  owner = open();
  assert.equal(owner.list()[0].replica, machine.replica);
  const saved = await owner.sync(machine.id);
  assert.equal(saved.pending, 0);
  assert.equal(saved.conflict, false);
  assert.equal(saved.published, saved.applied);
  assert.equal(readFileSync(machine.directory + "/notes", "utf8"), "Pi");
  const joined = await files.head();
  assert.equal((await files.read(joined, "from-mac")).toString(), "mac");
  assert.equal((await files.read(1, "source")).toString(), "initial");
  await assert.rejects(files.edit(1, "source", Buffer.from("stale"), "stale"));
  await owner.resume(machine.id);
  if (remote) {
    await remote("reply", saved.published);
    let latest = joined;
    for (let i = 0; i < 12 && latest === joined; i++) {
      const changes = await files.changes(joined, 2000);
      if (changes.revisions.length) latest = changes.revisions[0].position;
    }
    assert.ok(latest > joined);
    await owner.waitApplied(machine.id, files.id(latest), 30000);
    assert.equal(readFileSync(machine.directory + "/from-linux", "utf8"), "linux");
  }
  const position = await files.head();
  await thread.submit("from-mac", "read from-mac");
  await thread.wait("turnEnded", 2);
  assert.match((await thread.wait("assistant", 2)).text, /mac/);
  const machineState = root + "/machine";
  const { placement, plan } = nativeComputer(tree);
  const binding = {
    computer: placement.computer.id,
    environment: placement.environment,
    profile: placement.profile,
  };
  const command = [
    'test "$(cat "$XDG_CACHE_HOME/installed")" = local-host-setup || exit 1',
    "cat notes",
    "mkdir node_modules",
    "printf machine-only-wve293-shell >node_modules/fixture",
    "printf machine-only-wve293-shell-env >.env.test",
    "printf result >>computed",
    "exit 7",
  ].join("; ");
  let provider: HostProvider | undefined;
  let child: ReturnType<typeof spawn> | undefined;
  let attempts = 0;
  // Only the explicit fixture Session is allowed to select this Computer.
  // Resolve its exact approved revision before acquiring the disposable replica.
  compute = {
    resolve: ({ tree: selected, home, minimumRevision }) =>
      selected === tree && home === "build" && (minimumRevision ?? 0) <= position
        ? { home, tree, revision: position, placement: binding }
        : null,
    describe: () => command,
    authorized: ({ target, args }) =>
      target.tree === tree && target.revision === position && args.command === command,
    async start(op) {
      assert.equal(++attempts, 1);
      const replica = await PandoReplica.attach({
        mode,
        repository,
        binary,
        state: root + "/state",
        tree: files,
        lifetime: "disposable",
      });
      child = spawn(host, ["serve", machineState, replica.attachment.directory], { stdio: "inherit" });
      await until(async () => existsSync(machineState + "/control.sock"));
      provider = new HostProvider({
        connector: [host, "connect", machineState],
        replica,
        placement,
        plan,
        db,
      });
      return commands(provider).start(op);
    },
    reconcile: (op) => commands(provider!).reconcile(op),
    publish: (op) => commands(provider!).publish(op),
  };
  try {
    // The file-only instance never registered weave_shell. Reopen the same
    // Thread with the additional service. No lease is acquired by opening it.
    await thread.restart();
    await thread.thread.setHome("build");
    await thread.submit("shell", "run " + command);
    assert.equal((await thread.wait("toolProposed", 3)).tool, "weave_shell");
    assert.equal(existsSync(machineState) || existsSync(root + "/state"), false);
    await approveTool("shell", 3);
    assert.equal((await thread.wait("toolEnded", 3)).outcome, "failed");
    assert.match((await thread.wait("assistant", 3)).text, /Exit 7\nPi/);
    assert.equal(attempts, 1);
    await thread.submit("read-back", "read computed");
    await thread.wait("turnEnded", 4);
    assert.match((await thread.wait("assistant", 4)).text, /result/);
  } finally {
    await provider?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
  }
  const revision = await files.head();
  assert.equal(revision, position + 1);
  assert.equal((await files.read(revision, "computed")).toString(), "result");
  t.diagnostic(
    "Sessionless Pi edit, offline merge, approved weave_shell exit 7 and Pi read-back at " +
      files.id(revision),
  );
  await owner.waitApplied(machine.id, files.id(revision), 30000);
  assert.equal(readFileSync(machine.directory + "/computed", "utf8"), "result");
  if (remote) {
    await remote("finish", files.id(revision));
    t.diagnostic("Mac and restarted Linux watcher applied the same shell revision " + files.id(revision));
  }
  assert.equal(readFileSync(machine.directory + "/.git/config", "utf8"), "machine-only-wve293-mac-git");
  assert.equal(readFileSync(machine.directory + "/.env", "utf8"), "machine-only-wve293-mac-env");
  assert.equal(readFileSync(machine.directory + "/target/compiled", "utf8"), "machine-only-wve293-mac-build");
  assert.ok(!existsSync(machine.directory + "/node_modules"));
  await owner.detach(machine.id);
  const restored = await owner.attach(tree, root + "/restored");
  await owner.waitApplied(restored.id, files.id(revision));
  assert.deepEqual(readFileSync(restored.directory + "/untouched"), Buffer.alloc(1024 * 1024, 12));
  for (const path of [".git", ".env", ".env.test", "target", "node_modules", ".cache"]) {
    assert.ok(!existsSync(restored.directory + "/" + path));
  }
  await owner.detach(restored.id);
  assert.equal(
    readFileSync(root + "/uploads", "utf8")
      .trim()
      .split("\n").length,
    1,
  );
});
