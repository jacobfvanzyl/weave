import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { CommandAction, CommandResult } from "../../../protocol/thread/v2.ts";
import { fixture, read, edit, backgroundCommand } from "./fly-fixture.ts";
import { outbound } from "./outbound.ts";
import { client } from "./paired-cli.ts";
import { privateTree } from "./private.ts";
import { pair } from "./client.ts";
import { control } from "./process.ts";

const options = { skip: !process.env.WEAVE_TEST_PRIVATE || !process.env.WEAVE_TEST_TREE_CLI, timeout: 90000 };
const computer = "desk",
  tree = "working";
const device = (who: Awaited<ReturnType<typeof pair>>) => async (action: CommandAction) => {
  const r = await who.catalog({ kind: "command", action });
  assert.equal(r.kind, "command", JSON.stringify(r));
  return r.result;
};
function execution(r: CommandResult) {
  assert.equal(r.kind, "execution", JSON.stringify(r));
  return r;
}
function output(r: CommandResult) {
  return Buffer.concat(execution(r).output.map((c) => Buffer.from(c.data, "base64"))).toString();
}
async function setup(
  t: TestContext,
  project: Parameters<typeof outbound>[1] & { ipad: Awaited<ReturnType<typeof pair>> },
) {
  const host = await outbound(t, project);
  await host.manage({ kind: "register", registration: host.registration });
  const mac = device(project.mac),
    tablet = device(project.ipad);
  const run = { kind: "exec", computer, command: "uname -sm", key: "first" } as const;
  assert.equal((await mac(run)).kind, "refused");
  host.start();
  await host.ready();
  return { host, mac, tablet, run };
}

test(
  "independent Sprite writers overlap, a queued writer can stop and only the last release parks",
  options,
  async (t) => {
    const { p, f, mac, ipad, status } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    const computer = "fly-sprite";
    const a = device(mac),
      b = device(ipad);
    const other = await ipad.catalog({ kind: "createProject", name: "Another", key: "second-project" });
    assert.equal(other.kind, "project");
    const run = { kind: "exec", computer, command: backgroundCommand, tree, key: "active" } as const;
    const first = execution(await a(run)).info.id;
    const jobs = control(ipad);
    await jobs.until(first, (j) => j.state === "running");
    const behind = execution(await b({ ...run, key: "behind" })).info.id;
    const second = execution(await b({ ...run, key: "independent", tree: other.project.id })).info.id;
    await jobs.until(second, (j) => j.state === "running");
    assert.equal(execution(await a({ kind: "status", id: behind })).info.state, "queued");
    assert.equal(f.launches, 2);
    const third = execution(
      await b({ kind: "exec", computer, command: "uname -sm", key: "no-tree", waitMs: 8000 }),
    );
    assert.equal(third.info.exitCode, 0);
    assert.equal(output(third), "Linux x86_64\n");
    assert.equal(f.events.includes("stop"), false);
    await a({ kind: "stop", key: "stop-queued", id: behind });
    await jobs.until(behind, (j) => j.state === "cancelled");
    await b({ kind: "stop", key: "stop-second", id: second });
    await jobs.until(second, (j) => j.state === "cancelled");
    assert.equal(f.phase, "running");
    assert.equal(execution(await b({ kind: "status", id: first })).info.state, "running");
    assert.equal(execution(await a(run)).info.id, first);
    await a({ kind: "stop", key: "stop-first", id: first });
    await jobs.until(first, (j) => j.state === "cancelled");
    assert.equal(f.phase, "cold");
    assert.equal(f.events.filter((e) => e === "stop").length, 1);
    assert.equal(f.launches, 3);
    assert.equal((await status()).state, "ready");
  },
);
test("a lost final stop reply never repeats cleanup, command or paid wake", options, async (t) => {
  const { p, f, mac, status } = await fixture(t, true);
  await p.operator("compute/authorize", f.grant);
  f.loseStop = true;
  const action = {
    kind: "exec",
    computer: "fly-sprite",
    key: "lost-stop",
    command: "uname -sm",
    waitMs: 0,
  } as const;
  const id = execution(await device(mac)(action)).info.id;
  await control(mac).until(id, (r) => r.state === "succeeded");
  for (let i = 0; i < 100 && (await status()).state !== "ready"; i++) await delay(90);
  assert.equal((await status()).state, "ready");
  assert.equal(execution(await device(mac)(action)).info.id, id);
  assert.equal(f.launches, 1);
  assert.equal(f.cleaned.length, 1);
  assert.equal(f.events.filter((e) => e === "start").length, 1);
  assert.equal(f.events.filter((e) => e === "stop").length, 1);
  assert.equal(f.phase, "cold");
});

test(
  "scratch processes stop independently and a missing writer proof prevents last release",
  options,
  async (t) => {
    const { p, f, mac, ipad } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    const run = { kind: "exec", computer: "fly-sprite", command: backgroundCommand } as const;
    const jobs = control(mac),
      a = device(mac),
      b = device(ipad);
    const first = execution(await a({ ...run, key: "a" })).info.id;
    await jobs.until(first, (j) => j.state === "running");
    const second = execution(await b({ ...run, key: "b" })).info.id;
    await jobs.until(second, (j) => j.state === "running");
    assert.equal(f.launches, 2);
    await a({ kind: "stop", key: "stop-a", id: first });
    await jobs.until(first, (j) => j.state === "cancelled");
    assert.equal(f.phase, "running");
    assert.equal(execution(await b({ kind: "status", id: second })).info.state, "running");
    f.loseExitProof = true;
    await b({ kind: "stop", key: "stop-b", id: second });
    await jobs.until(second, (j) => j.state === "publishing");
    assert.equal(f.phase, "running");
    f.loseExitProof = false;
    await jobs.until(second, (j) => j.state === "cancelled");
    assert.equal(f.phase, "cold");
    assert.equal(f.launches, 2);
  },
);
test(
  "two native Threads overlap on the named Sprite and stopping one leaves the other active",
  options,
  async (t) => {
    const { p, f, mac, ipad, account } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    await account.login(p);
    const run = device(mac);
    const start = async (name: string) => {
      const thread = await mac.thread(await mac.create(name));
      t.after(() => thread.close());
      let requested = false;
      account.usage.reply = () => {
        if (requested) return "Done.";
        requested = true;
        return {
          call_id: "call-" + name,
          name: "weave_exec",
          arguments: JSON.stringify({ computer: "fly-sprite", command: backgroundCommand }),
        };
      };
      const turnId = "turn-" + name;
      await thread.submit(turnId, "Start");
      const { pending } = await thread.until("state", (s) => !!s.pending);
      thread.send({
        kind: "command",
        generation: thread.generation,
        key: "allow-" + name,
        turnId,
        action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
      });
      return thread;
    };
    await start("first");
    async function running(n: number) {
      for (let i = 0; i < 110; i++) {
        const r = await run({ kind: "commands" });
        assert.equal(r.kind, "commands");
        const items = r.commands.filter((job) => job.state === "running" && job.computer === "fly-sprite");
        if (items.length === n) return items;
        await delay(100);
      }
      throw Error("Commands did not overlap");
    }
    const [first] = await running(1);
    await start("second");
    const both = await running(2);
    const second = both.find((r) => r.id !== first.id)!;
    assert.equal(f.launches, 2);
    await device(ipad)({ kind: "stop", key: "cancel-second", id: second.id });
    await control(ipad).until(second.id, (r) => r.state === "cancelled");
    assert.equal((await running(1))[0].id, first.id);
    assert.equal(f.phase, "running");
    await run({ kind: "stop", key: "cancel-first", id: first.id });
    await control(ipad).until(first.id, (r) => r.state === "cancelled");
    assert.equal(f.phase, "cold");
    assert.equal(f.events.filter((e) => e === "stop").length, 1);
  },
);
test("large standalone scripts cross workerd without an oversized Sprite URL", options, async (t) => {
  const { p, f, mac, status } = await fixture(t, true);
  await p.operator("compute/authorize", f.grant);
  f.streamCommand = "set -eu\n# " + "A".repeat(9700) + "\nprintf 'ok\\n'";
  const run = {
    kind: "exec",
    computer: "fly-sprite",
    key: "long",
    command: f.streamCommand,
    waitMs: 9000,
  } as const;
  const result = execution(await device(mac)(run));
  assert.equal(result.info.state, "succeeded");
  assert.equal(output(result), "streamed\n");
  assert.equal(execution(await device(mac)(run)).info.id, result.info.id);
  assert.equal(f.launches, 1);
  assert.equal((await status()).state, "ready");
  assert.deepEqual(f.bad, []);
});

test(
  "a failed owner release rolls back the queue, provider caches and durable reservation",
  options,
  async (t) => {
    const { p, f, mac, status } = await fixture(t, true, false, false, (config) => {
      const modules = config.manifest!.modules;
      modules["original.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
      import { Compute as Live } from "./original.mjs";
      export { default, Authority, Dispatcher, Tree, ModelGrant } from "./original.mjs";
      export class Compute extends Live {
        async owner(method, data) {
          if (method !== "compute/release-unknown" || await this.ctx.storage.get("injected"))
            return super.owner(method, data);
          const { sql } = this.ctx.storage;
          await this.ctx.storage.put("injected", true);
          sql.exec("CREATE TRIGGER break_release BEFORE UPDATE ON processes WHEN json_extract(NEW.data,'$.coldRelease.at') IS NOT NULL BEGIN SELECT RAISE(ABORT,'test failure'); END");
          try { return await super.owner(method, data); }
          finally { sql.exec("DROP TRIGGER break_release"); }
        }
      }`,
      };
    });
    await p.operator("compute/authorize", f.grant);
    f.refuseLaunch = true;
    const run = {
      kind: "exec",
      computer: "fly-sprite",
      key: "fault",
      command: "uname -sm",
      waitMs: 9000,
    } as const;
    const { info } = execution(await device(mac)(run));
    const proof = { id: info.id, machine: f.grant.machine.id, grant: (await status()).grantId };
    f.phase = "cold";
    assert.equal((await p.post("compute/release-unknown", proof)).status, 400);
    for (const restart of [false, true]) {
      if (restart) await p.restart();
      assert.deepEqual(await p.operator("compute/check-unknown", proof), {
        id: info.id,
        reservation: "held",
      });
      assert.equal((await status()).state, "active");
    }
    await p.operator("compute/release-unknown", proof);
    assert.equal((await status()).state, "ready");
    assert.equal(f.launches, 0);
  },
);

test("an unknown Sprite launch with a Working Tree retains its lease even when cold", options, async (t) => {
  const { p, f, mac, status } = await fixture(t, true);
  await p.operator("compute/authorize", f.grant);
  f.refuseLaunch = true;
  const run = {
    kind: "exec",
    computer: "fly-sprite",
    key: "tree",
    command: "uname -sm",
    tree,
    revision: 2,
    waitMs: 9000,
  } as const;
  const { info } = execution(await device(mac)(run));
  assert.equal(info.state, "unknown");
  f.phase = "cold";
  const proof = { id: info.id, machine: f.grant.machine.id, grant: (await status()).grantId };
  for (const action of ["check", "release"])
    assert.equal((await p.post("compute/" + action + "-unknown", proof)).status, 400);
  assert.equal((await status()).state, "active");
  assert.equal(f.launches, 0);
  assert.deepEqual(f.cleaned, []);
  assert.deepEqual(f.bad, []);
});

test(
  "named exec on an empty installation never needs an initialized tree, plan, Thread or Session",
  options,
  async (t) => {
    const p = await privateTree(t, (c) => {
      c.env!.COMPUTE = { type: "durable-object", worker: c.name, exportName: "Compute" };
      c.exports!.Compute = { type: "durable-object", storage: "sqlite" };
      delete c.env!.BUCKET;
    });
    const project = { p, mac: await pair(p), ipad: await pair(p) };
    const { run, mac, tablet, host } = await setup(t, project);
    const menu = await mac({ kind: "inventory" });
    assert.equal(menu.kind, "inventory");
    assert.deepEqual(
      menu.computers.map((c) => [c.id, c.available]),
      [[computer, true]],
    );
    assert.equal((await mac({ ...run, computer: "missing" })).kind, "refused");
    const result = execution(await mac({ ...run, waitMs: 8000 }));
    assert.equal(result.info.state, "succeeded", JSON.stringify(result));
    assert.equal(result.info.tree, null);
    assert.equal(result.info.revision, null);
    assert.equal(result.info.published, null);
    assert.match(output(result), /^(Darwin|Linux) /);
    const { id } = result.info;
    assert.equal(execution(await tablet(run)).info.id, id);
    assert.equal((await mac({ ...run, command: "echo different" })).kind, "refused");
    assert.equal(output(await tablet({ kind: "output", id })), output(result));
    const roots = await readdir(join(host.env.HOME, "weave/computer/work"));
    assert.equal(roots.length, 1);
    assert.match(roots[0], /^weave-local-/);
    await p.restart();
    await host.ready();
    assert.equal(execution(await tablet(run)).info.id, id);
    assert.equal((await tablet({ kind: "attachments" })).kind, "attachments");
  },
);

test(
  "explicit and implicit tree sync reuse a checkout and publish edits on nonzero exit",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { mac, tablet, host } = await setup(t, project);
    const attach = { kind: "attach", key: "mount", computer, tree } as const;
    const receipt = await mac(attach);
    assert.equal(receipt.kind, "attached", JSON.stringify(receipt));
    assert.equal(receipt.attachment.revision, 2);
    assert.deepEqual(await tablet(attach), receipt);
    const path = await host.checkout();
    assert.equal(await readFile(join(path, "project"), "utf8"), "original");
    const saved = await project.mac.catalog(edit(project.confirmed, "updated"));
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    const run = {
      kind: "exec",
      computer,
      tree,
      command: "cat project; printf changed > project; exit 7",
      key: "save",
      waitMs: 9000,
    } as const;
    assert.equal((await tablet({ ...run, revision: 2 })).kind, "refused");
    const result = execution(await tablet({ ...run, revision: 3 }));
    assert.equal(result.info.exitCode, 7, JSON.stringify(result));
    assert.equal(result.info.published, 4);
    assert.equal(output(result), "updated");
    const value = await project.mac.catalog(read);
    assert.ok(value.kind === "tree" && value.result.kind === "read" && atob(value.result.data) === "changed");
    assert.equal(await host.checkout(), path);
    const detach = { kind: "detach", key: "detach", computer, tree } as const;
    assert.equal((await mac(detach)).kind, "detached");
    assert.deepEqual(await mac({ kind: "attachments" }), { kind: "attachments", attachments: [] });
    const implicit = execution(await mac({ ...run, key: "implicit", command: "cat project" }));
    assert.equal(output(implicit), "changed");
    assert.equal(await host.checkout(), path);
    assert.equal((await tablet(detach)).kind, "detached");
    const list = await tablet({ kind: "attachments" });
    assert.ok(list.kind === "attachments" && list.attachments.length === 1 && !list.attachments[0].explicit);
    assert.deepEqual(project.f.events, []);
  },
);

test(
  "a conflicted Mac recovers to its own tree after restart while the Sprite has no tree",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { p, f, status } = project;
    await p.operator("compute/authorize", f.grant);
    const { mac, tablet, host } = await setup(t, project);
    const sprite = execution(
      await mac({ kind: "exec", computer: "fly-sprite", key: "scratch", command: "uname -sm", waitMs: 9000 }),
    );
    assert.equal(sprite.info.state, "succeeded");
    assert.equal(sprite.info.tree, null);
    const started = execution(
      await mac({
        kind: "exec",
        computer,
        tree,
        key: "race",
        command: "printf computer > project; sleep 2",
        waitMs: 0,
      }),
    );
    const { id } = started.info;
    const jobs = control(project.mac);
    await jobs.until(id, (r) => r.state === "running");
    const saved = await project.ipad.catalog(edit(project.confirmed, "device"));
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    await jobs.until(id, (r) => r.state === "conflict");
    const pending = (await status()).pending;
    assert.ok(pending);
    await p.restart();
    await host.ready();
    const detach = { kind: "detach", computer, tree, key: "remove" } as const;
    assert.equal((await tablet(detach)).kind, "refused");
    await p.operator("compute/rescue-page", { digest: pending.digest, kind: "manifest", cursor: null });
    const rescued = await p.operator<{ folder: string; revision: number }>("compute/keep-both", pending);
    assert.equal(rescued.revision, 4);
    await jobs.until(id, (r) => r.published === 4);
    assert.deepEqual(await p.operator("compute/keep-both", pending), rescued);
    const original = await project.mac.catalog(read);
    assert.ok(
      original.kind === "tree" && original.result.kind === "read" && atob(original.result.data) === "device",
    );
    const copy = await project.mac.catalog({
      kind: "tree",
      action: { kind: "read", path: rescued.folder + "/files/project" },
    });
    assert.ok(copy.kind === "tree" && copy.result.kind === "read" && atob(copy.result.data) === "computer");
    assert.equal((await tablet(detach)).kind, "detached");
    assert.equal(f.launches, 1);
  },
);

test(
  "replay and active commands stay with the right checkout across Computers and restart",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { p, f } = project;
    await p.operator("compute/authorize", f.grant);
    const { mac, tablet, host } = await setup(t, project);
    const second = await outbound(t, project, "bench");
    await second.manage({ kind: "register", registration: second.registration });
    second.start();
    await second.ready();
    const a = execution(
      await mac({ kind: "exec", computer, command: "printf original-output", key: "local", waitMs: 7000 }),
    );
    assert.equal(output(a), "original-output");
    const b = execution(
      await tablet({ kind: "exec", computer, command: "cat project", tree, key: "other", waitMs: 7000 }),
    );
    assert.equal(output(b), "original");
    const c = execution(
      await mac({
        kind: "exec",
        computer: "bench",
        tree,
        command: "read -r line; echo GOT-$line",
        pty: true,
        key: "long",
      }),
    );
    const id = c.info.id;
    for (let i = 0; i < 40; i++) {
      if (execution(await tablet({ kind: "status", id })).info.state === "running") break;
      await delay(150);
    }
    assert.equal(execution(await tablet({ kind: "status", id })).info.state, "running");
    assert.equal(output(await tablet({ kind: "output", id: a.info.id })), "original-output");
    const sync = await mac({ kind: "attach", tree, computer, key: "independent" });
    assert.equal(sync.kind, "attached", JSON.stringify(sync));
    const d = execution(
      await mac({
        kind: "exec",
        computer: "fly-sprite",
        command: "uname -sm",
        key: "other-machine",
        waitMs: 9000,
      }),
    );
    assert.match(output(d), /Linux/);
    assert.equal(f.launches, 1);
    await p.restart();
    await host.ready();
    await second.ready();
    const current = execution(await tablet({ kind: "status", id }));
    assert.equal(current.info.state, "running");
    assert.equal(output(await tablet({ kind: "output", id: b.info.id })), "original");
    assert.equal(output(await tablet({ kind: "output", id: a.info.id })), "original-output");
    const reopen = await project.ipad.catalog({ kind: "process", action: { kind: "logs", id: a.info.id } });
    assert.ok(
      reopen.kind === "process" &&
        reopen.result.kind === "logs" &&
        atob(reopen.result.output[0].data) === "original-output",
    );
    await tablet({ kind: "input", id, epoch: current.info.epoch, key: "line", text: "verified\n" });
    const exit = execution(await mac({ kind: "wait", id, waitMs: 9000 }));
    assert.equal(exit.info.state, "succeeded", JSON.stringify(exit));
    assert.match(output(exit), /GOT-verified/);
  },
);

test(
  "a PTY command survives two viewers, preserves input epoch, can be resized and stopped",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { mac, tablet } = await setup(t, project);
    const a = execution(
      await mac({
        kind: "exec",
        computer,
        command: "read -r word; printf 'HELLO %s' \"$word\"; sleep 30",
        pty: true,
        key: "interact",
      }),
    );
    const { id } = a.info;
    let info = a.info;
    for (let i = 0; i < 45 && info.state !== "running"; i++) {
      await delay(150);
      info = execution(await tablet({ kind: "status", id })).info;
    }
    assert.equal(info.state, "running", JSON.stringify(info));
    const epoch = info.epoch;
    const input = { kind: "input", key: "one", id, epoch, text: "there\n" } as const;
    await tablet({ kind: "resize", key: "r", epoch, id, columns: 96, rows: 34 });
    assert.equal((await tablet({ ...input, epoch: epoch + 10 })).kind, "refused");
    assert.equal((await mac(input)).kind, "execution");
    await tablet(input);
    let bytes = "";
    for (let i = 0; i < 40 && !bytes.includes("HELLO there"); i++) {
      await delay(150);
      bytes = output(await tablet({ kind: "output", id }));
    }
    assert.match(bytes, /HELLO there/);
    assert.equal((await tablet({ kind: "stop", id, key: "stop" })).kind, "execution");
    const done = execution(await mac({ kind: "wait", id, waitMs: 8000 }));
    assert.equal(done.info.state, "cancelled", JSON.stringify(done));
  },
);

test(
  "the paired Rust CLI runs literal arguments, returns handles, reconnects and propagates remote failure",
  options,
  async (t) => {
    const project = await fixture(t, true);
    await setup(t, project);
    const { json, cli } = await client(t, project.p);
    assert.equal((await json("compute", "--json", "list")).computers[0].id, computer);
    const out = await cli(["compute", "exec", computer, "--", "uname", "-sm"]);
    assert.match(out.toString(), /^(Darwin|Linux) /);
    const args = [
      "compute",
      "exec",
      computer,
      "--json",
      "--detach",
      "--key",
      "safe",
      "--",
      "printf",
      "%s",
      "$(exit 55) 'quoted'",
    ];
    const start = await json(...args);
    assert.equal(start.kind, "execution");
    const id = start.info.id;
    assert.equal((await json(...args)).info.id, id);
    assert.equal((await cli(["compute", "wait", id])).toString(), "$(exit 55) 'quoted'");
    assert.equal((await json("compute", "status", id, "--json")).info.state, "succeeded");
    assert.equal((await json("api", "call", "compute.status", "--args", JSON.stringify({ id }))).info.id, id);
    const result = await cli(
      ["compute", "exec", computer, "--", "sh", "-c", "echo synthetic-error >&2; exit 13"],
      /synthetic-error/,
    );
    assert.equal(result.length, 0);
  },
);

test(
  "a named Sprite uses private storage, parks after output and powers an explicit attachment without dispatch",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { p, f, mac } = project;
    const computer = "fly-sprite";
    await p.operator("compute/authorize", f.grant);
    const call = device(mac);
    const inventory = await call({ kind: "inventory" });
    assert.ok(inventory.kind === "inventory" && inventory.computers[0].limitCents === 500);
    const result = execution(
      await call({ kind: "exec", command: "uname -sm", computer, key: "uname", waitMs: 8500 }),
    );
    assert.equal(result.info.state, "succeeded", JSON.stringify(result));
    assert.equal(result.info.tree, null);
    assert.match(output(result), /Linux/);
    assert.equal(f.launches, 1);
    assert.equal(f.phase, "cold");
    assert.ok(!f.events.some((e) => ["install", "replica", "capture"].includes(e)));
    const attachment = await call({ kind: "attach", tree, computer, key: "hydrate" });
    assert.equal(attachment.kind, "attached", JSON.stringify(attachment));
    assert.equal(f.launches, 1);
    assert.equal(f.phase, "cold");
    const launch = execution(
      await call({ kind: "exec", command: "bash -i", pty: true, computer, key: "pty" }),
    );
    const id = launch.info.id;
    for (let n = 0; n < 50 && f.launches === 1; n++) await delay(100);
    assert.equal(f.launches, 2);
    f.release();
    assert.equal(execution(await call({ kind: "wait", id, waitMs: 8000 })).info.exitCode, 0);
    assert.equal(f.phase, "cold");
  },
);

test(
  "a slow explicit attachment leaves history, replay and other command controls available",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { f, p } = project;
    await p.operator("compute/authorize", f.grant);
    const { mac, tablet } = await setup(t, project);
    const sprite = "fly-sprite";
    const prior = execution(
      await mac({ kind: "exec", computer: sprite, command: "uname -sm", key: "first-sprite", waitMs: 8500 }),
    );
    assert.equal(prior.info.state, "succeeded");
    const { id } = execution(
      await mac({ kind: "exec", computer, command: "printf ready; exec sleep 60", key: "other" }),
    ).info;
    const jobs = control(project.mac);
    await jobs.until(id, (j) => j.state === "running");
    const opened = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    f.beforeTransfer = async () => {
      opened.resolve();
      await release.promise;
    };
    const mount = mac({ kind: "attach", computer: sprite, tree, key: "slow" });
    const timer = setTimeout(() => release.resolve(), 15000);
    try {
      await Promise.race([opened.promise, mount.then(() => assert.fail("Transfer never opened"))]);
      const [inventory, copies, activity, home] = await Promise.all([
        tablet({ kind: "inventory" }),
        tablet({ kind: "attachments" }),
        tablet({ kind: "commands" }),
        project.ipad.catalog({ kind: "process", action: { kind: "list" } }),
      ]);
      assert.equal(inventory.kind, "inventory");
      assert.equal(copies.kind, "attachments");
      assert.ok(activity.kind === "commands" && activity.commands.some((c) => c.id === id));
      assert.ok(home.kind === "process" && home.result.kind === "list");
      for (const kind of ["output", "wait"] as const) {
        const replay = await tablet({ kind, id: prior.info.id });
        assert.match(output(replay), /Linux/);
      }
      assert.equal(execution(await tablet({ kind: "status", id })).info.state, "running");
      await tablet({ kind: "stop", id, key: "cancel-other" });
      await jobs.until(id, (j) => j.state === "cancelled");
      const independent = execution(
        await tablet({
          kind: "exec",
          computer,
          key: "independent",
          command: "printf independent",
          waitMs: 5000,
        }),
      );
      assert.equal(output(independent), "independent");
      const blocked = await tablet({
        kind: "exec",
        computer: sprite,
        tree,
        key: "too-early",
        command: "uname -sm",
      });
      assert.ok(blocked.kind === "refused" && /attach/i.test(blocked.message));
      assert.equal(f.launches, 1);
      assert.equal(f.phase, "running");
    } finally {
      clearTimeout(timer);
      release.resolve();
    }
    assert.equal((await mount).kind, "attached");
    assert.equal(f.phase, "cold");
  },
);

test("a Sprite setup disconnect never repeats setup or dispatches without proof", options, async (t) => {
  const { f, mac, p } = await fixture(t, true);
  await p.operator("compute/authorize", f.grant);
  const call = device(mac);
  for (const fault of ["lost", "missing", "reject", "disconnected", "handshake"] as const) {
    const start = f.setupScripts.length;
    const launches = f.launches;
    f.setupFault = fault;
    const action = {
      kind: "exec",
      command: "uname -sm",
      computer: "fly-sprite",
      key: fault,
      waitMs: 8500,
    } as const;
    const result = execution(await call(action));
    const ok = fault === "lost" || fault === "handshake";
    assert.equal(result.info.state, ok ? "succeeded" : "failed", fault);
    assert.equal(f.phase, "cold");
    const scripts = f.setupScripts.slice(start);
    const create = scripts[0].match(/^\/bin\/mkdir -m 700 (weave-env-[0-9a-f-]{36}) /);
    assert.ok(create);
    assert.equal(scripts.filter((s) => s.startsWith("/bin/mkdir ")).length, 1);
    if (fault !== "handshake") {
      assert.equal(scripts.length, ok ? 4 : fault === "reject" ? 1 : 2);
      if (fault !== "reject") {
        assert.ok(scripts[1].includes(create[1]));
        assert.match(scripts[1], /-f \.ready/);
        assert.doesNotMatch(scripts[1], /mkdir|chmod|> \.ready|python3/);
      }
    }
    assert.equal(execution(await call(action)).info.id, result.info.id);
    assert.equal(f.launches, launches + Number(ok));
  }
});

test(
  "named Pi discovery, attachment and tree-free execution use the journal and explicit target",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { p, mac, ipad, account } = project;
    await setup(t, project);
    await account.login(p);
    const thread = await mac.thread(await mac.create("named"));
    const steps = [
      { name: "weave_computers", args: {} },
      { name: "weave_attach", args: { computer, tree } },
      { name: "weave_attachments", args: {} },
      { name: "weave_exec", args: { computer, command: "echo testing" } },
      { name: "weave_api", args: { method: "compute.commands", args: { computer } } },
    ];
    let step = 0;
    account.usage.reply = (payload) => {
      const tools = payload.tools ?? payload.input.flatMap((i) => i.tools ?? []);
      assert.ok(tools.some((t) => t.name === "weave_exec"));
      assert.ok(!tools.some((t) => t.name === "weave_shell" || t.name === "weave_terminal"));
      const next = steps[step++];
      return next ? { call_id: "c" + step, name: next.name, arguments: JSON.stringify(next.args) } : "Done.";
    };
    for (let i = 0; i < steps.length; i++) {
      step = i;
      const stop = i + 1;
      const original = account.usage.reply;
      account.usage.reply = (payload) => (step >= stop ? "Done." : original(payload));
      const turnId = "turn" + i;
      await thread.submit(turnId, "Inspect");
      if (i === 1 || i === 3) {
        const { pending } = await thread.until("state", (s) => !!s.pending);
        thread.send({
          kind: "command",
          generation: thread.generation,
          key: "allow" + i,
          turnId,
          action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
        });
      }
      await thread.until("entry", (e) => e.item.kind === "turnEnded");
      account.usage.reply = original;
    }
    thread.close();
    const queue = await device(ipad)({ kind: "commands" });
    assert.ok(queue.kind === "commands" && queue.commands.length === 1 && queue.commands[0].tree === null);
    const mounts = await device(ipad)({ kind: "attachments" });
    assert.ok(mounts.kind === "attachments" && mounts.attachments.length === 1);
    assert.ok(JSON.stringify(account.usage.requests).includes(queue.commands[0].id));
  },
);
