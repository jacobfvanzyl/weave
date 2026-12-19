import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { binary } from "./permanent.ts";
import { info, logs, machineProcesses, second, start } from "./process-fixture.ts";
import { until } from "./machine.ts";
import { open } from "./native-client.ts";
import { processTools } from "../native/processes.ts";
import { connectedFixtures } from "../native/fixture.ts";

const options = { skip: !binary };
const allow = (requestId: string | null | undefined) => ({
  kind: "answer",
  requestId,
  answer: { kind: "decision", allow: true },
});

test(
  "a shared Terminal and two independent commands on one Host survive a controller restart",
  options,
  async (t) => {
    const host = await machineProcesses(t);
    const { port, root } = host;
    const id = await start(port, { key: "term", name: "build", shell: "sh" });
    await until(async () => (await info(port, id)).state === "running");
    assert.equal((await info(port, id)).deadline, null);
    const send = {
      kind: "input" as const,
      id,
      key: "one",
      epoch: 0,
      text: "printf x >> proof; printf 'hello-%s\\n' host\n",
    };
    await port.person(send);
    await port.person(send);
    await assert.rejects(port.person({ ...send, text: "exit\n" }), /Conflicting/);
    await until(async () => (await logs(port, id, 0, true)).screen?.includes("hello-host") === true);
    const next = await start(port, { key: "second", command: "cat proof; echo ran >> proof; exit 7" });
    await until(async () => (await info(port, next)).state === "failed");
    assert.equal((await info(port, next)).exitCode, 7);
    assert.equal((await info(port, next)).published, 1);
    assert.equal((await logs(port, next)).text, "x");
    assert.equal((await info(port, id)).state, "running");
    await host.restart();
    assert.equal((await info(port, id)).state, "running");
    await port.person(send);
    const sibling = await start(port, { key: "sibling", command: "cat proof" });
    await until(async () => (await info(port, sibling)).state === "succeeded");
    assert.equal((await logs(port, sibling)).text, "xran\n");
    assert.equal(readFileSync(join(root, "proof"), "utf8"), "xran\n");
    await port.person({ kind: "stop", id, key: "stop" });
    await until(async () => (await info(port, id)).state === "cancelled");
    assert.equal((await info(port, id)).published, 1);
  },
);

test(
  "a sessionless Pi launches a background Process, first person input fences stale writes and a handoff is scoped",
  options,
  async (t) => {
    const { port, current } = await machineProcesses(t);
    let caller = "";
    const client = await open(t, async (sql, atomic, id) => {
      caller = id;
      return { ...(await connectedFixtures(sql, atomic, id)), processes: processTools(port, id) };
    });
    await client.submit(
      "1",
      "background printf ready; while read line; do printf 'seen-%s\\n' \"$line\"; done",
    );
    const proposal = await client.wait("toolProposed");
    assert.match(proposal.summary, /^printf · Computer permanent/);
    assert.match(proposal.summary, /Background · "printf ready; while read line; do printf .*done"/);
    assert.match(proposal.summary, /Continues after closing the view, Session or Thread/);
    assert.doesNotMatch(proposal.summary, /weave-env-[a-f0-9]{8}-/);
    assert.deepEqual(await port.person({ kind: "list" }), { kind: "list", processes: [], before: null });
    await client.command("yes", "1", allow(proposal.approvalId));
    const id = (await client.wait("toolStarted")).processId!;
    assert.match(id, /^wp-/);
    await client.wait("turnEnded");
    await until(async () => (await logs(port, id)).text === "ready");
    assert.equal((await info(port, id)).controller, caller);
    const request = { method: "process.input", args: { id, key: "pi", epoch: 0, text: "agent\n" } };
    const action = { name: "weave_api", args: request, key: "preview", home: null };
    const before = await port.agent(caller, { kind: "preview", request: action });
    assert.ok("approval" in before);
    const input = { kind: "input" as const, id, key: "human", epoch: 0, text: "owner\n" };
    await port.person(input);
    await port.person(input);
    assert.equal((await info(port, id)).controller, null);
    assert.equal((await info(port, id)).epoch, 1);
    await assert.rejects(port.agent(caller, { kind: "preview", request: action }), /Person controls/);
    await assert.rejects(
      port.person({ kind: "handoff", id, key: "stale", epoch: 0, threadId: caller }),
      /control changed/,
    );
    await port.person({ kind: "handoff", id, key: "give", epoch: 1, threadId: caller });
    await assert.rejects(port.agent(caller, { kind: "preview", request: action }), /Person controls/);
    await client.submit("2", "api " + JSON.stringify({ ...request, args: { ...request.args, epoch: 2 } }));
    await client.wait("turnEnded", 2);
    await until(async () => (await logs(port, id)).text === "readyseen-owner\nseen-agent\n");
    const rows = current.db.prepare("SELECT * FROM process_controls").all();
    assert.doesNotMatch(JSON.stringify(rows), /owner|agent/);
    assert.doesNotMatch(JSON.stringify(client.events()), /seen-owner/);
    await client.restart();
    await client.thread.closeThread();
    assert.equal((await info(port, id)).state, "running");
    await port.person({ kind: "handoff", id, key: "next", epoch: 2, threadId: second });
    assert.equal((await info(port, id)).controller, second);
    await port.person({ kind: "stop", id, key: "stop" });
    await until(async () => (await info(port, id)).state === "cancelled");
  },
);

test(
  "bounded replay reports a gap and still carries new output after a noisy command",
  options,
  async (t) => {
    const { port } = await machineProcesses(t);
    const id = await start(port, { key: "noisy", command: "printf '%100000s' x; printf marker" });
    await until(async () => (await info(port, id)).state === "succeeded");
    let page = await logs(port, id);
    assert.equal(page.gap, true);
    let text = page.text;
    while (page.output.length) {
      page = await logs(port, id, page.next);
      assert.equal(page.gap, false);
      text += page.text;
    }
    assert.equal(page.next, 100006);
    assert.ok(text.length <= 65536 && text.endsWith("xmarker"));
  },
);

test(
  "Terminal snapshot cursor includes every byte already drawn, independent of the monitor interval",
  options,
  async (t) => {
    const { port, current } = await machineProcesses(t, 0);
    const id = await start(port, { key: "screen", shell: "sh" });
    await current.processes.tick();
    const previous = (await logs(port, id)).next;
    await port.person({ kind: "input", id, key: "change", epoch: 0, text: "printf 'new-%s\\n' output\n" });
    let cursor = previous;
    await until(async () => {
      const page = await logs(port, id, 0, true);
      if (!page.screen?.includes("new-output")) return false;
      cursor = page.next;
      return true;
    });
    assert.ok(cursor > previous);
    await current.processes.tick();
    assert.doesNotMatch((await logs(port, id, cursor)).text, /new-output/);
    await port.person({ kind: "stop", id, key: "stop-screen" });
    await until(async () => {
      await current.processes.tick();
      return (await info(port, id)).state === "cancelled";
    });
  },
);
