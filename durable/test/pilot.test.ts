import { test } from "node:test";
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { ResourcesModule } from "../platform/resources.ts";
import { start, info, logs } from "./process-fixture.ts";

const bin = process.env.WEAVE_PILOT_BIN;
async function until(check: () => Promise<boolean>) {
  for (let i = 0; i < 120; i++) {
    if (await check()) return;
    await delay(150);
  }
  assert.fail("Pilot process timed out");
}

test(
  "the pilot keeps the owner and control socket outside the sandbox, publishes once and resumes a live Terminal",
  { skip: !bin || process.platform !== "linux", timeout: 65_000 },
  async (t) => {
    const dir = realpathSync(mkdtempSync("/tmp/wve338-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const module: ResourcesModule = await import(pathToFileURL(join(bin!, "pilot.mjs")).href);
    const load = (init = false) => module.open(dir, bin!, (id) => id === "personal", init);
    await assert.rejects(load(), /Missing pilot/);
    let service = await load(true);
    const { tree } = service.selection;
    const machine = join(dir, "machine");
    const sentinel = join(dir, "private-credential");
    writeFileSync(sentinel, "synthetic");
    const server = spawn(
      join(bin!, "weave-compute-host"),
      ["serve", machine, join(dir, "work"), "--launcher", join(bin!, "pilot-shell")],
      { stdio: "inherit" },
    );
    t.after(async () => {
      await service.close();
      if (server.exitCode === null && server.signalCode === null) {
        const done = once(server, "exit");
        server.kill();
        await done;
      }
    });
    await until(async () => existsSync(join(machine, "control.sock")));
    const port = service.processes;
    const resources = await port.person({ kind: "resources" });
    assert.equal(resources.kind, "resources");
    const { options, selected, revision: expected } = resources.choices;
    assert.equal(options.length, 2);
    assert.equal(options.find((o) => o.id === selected)?.computer, null);
    const choice = options.find((o) => o.computer === "homelab-pilot")!.id;
    assert.ok(service.services().resources!().some((o) => o.tree === tree && !o.profile));
    await assert.rejects(
      port.person({ kind: "plan", key: "stale", choice, expected: "old", command: "false" }),
    );
    await assert.rejects(
      port.person({ kind: "plan", key: "bad", choice: "sample", expected, command: "false" }),
    );
    await assert.rejects(
      port.person({ kind: "plan", key: "mixed", choice, expected, tree, command: "false" }),
    );
    const idle = await port.person({ kind: "list" });
    assert.equal(idle.kind, "list");
    assert.deepEqual(idle.processes, []);
    await assert.rejects(port.person({ kind: "plan", key: "outside", command: "date", tree: "unrelated" }));
    await assert.rejects(
      port.agent("another-application", {
        kind: "preview",
        request: { name: "weave_shell", home: null, key: "other", tree, args: { command: "date" } },
      }),
    );
    const command =
      'set -eu; test "$HOME" = /home/pilot && test "$PWD" = /work; test ! -e ' +
      sentinel +
      "; test ! -e " +
      machine +
      '/control.sock; test ! -e /var/home; test ! -e /sys; test ! -e /root; test -z "${WEAVE_COMPUTE_ROOT:-}"; python3 -B -m unittest; printf "once\\n" >> proof; pwd; exit 7';
    const id = await start(port, { key: "command", command, choice, expected });
    await until(
      async () => !["queued", "running", "starting", "publishing"].includes((await info(port, id)).state),
    );
    const result = await info(port, id),
      output = await logs(port, id);
    assert.equal(result.exitCode, 7, JSON.stringify({ result, output }));
    assert.match(output.text, /OK/);
    assert.match(output.text, /\/work/);
    assert.equal(result.published, 2);
    const term = await start(port, { key: "terminal", shell: "bash" });
    await until(async () => (await info(port, term)).state === "running");
    const type = {
      kind: "input" as const,
      key: "input",
      id: term,
      epoch: 0,
      text:
        'test "$PWD" = /work && test ! -e ' +
        sentinel +
        ' && printf "%s\\n" terminal >> proof && echo "T"$((2+3))"Y"\n',
    };
    await port.person(type);
    await until(async () => !!(await logs(port, term, 0, true)).screen?.includes("T5Y"));
    await service.close();
    service = await load();
    assert.equal(service.selection.tree, tree);
    assert.equal((await info(service.processes, term)).state, "running");
    await service.processes.person(type);
    // An echoed keystroke only proves delivery. Wait for the exact outgoing
    // revision before preparing a dependent command on the restarted service.
    const files = service.services().files;
    const target = files.resolve({
      home: null,
      key: "pin",
      name: "weave_read",
      args: { path: "proof" },
      tree,
    });
    assert.ok(target);
    await until(async () => (await files.pin!(target)).revision === 3);
    const second = await start(service.processes, { key: "second", command: "cat proof" });
    await until(async () => {
      const status = await info(service.processes, second);
      if (["cancelled", "failed", "unknown", "blocked"].includes(status.state))
        assert.fail(JSON.stringify(status));
      return status.state === "succeeded";
    });
    assert.equal((await logs(service.processes, second)).text, "once\nterminal\n");
    await service.processes.person({ kind: "stop", key: "stop", id: term });
    await until(async () => (await info(service.processes, term)).state === "cancelled");
    assert.equal((await info(service.processes, term)).published, 3);
  },
);
