import { open, prompt } from "./native-client.ts";
import type { Services, Target, Receipt, Snapshot } from "../native/types.ts";
import { fauxProvider, fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { configure } from "../native/model.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { local } from "../native/local.ts";
import { PublicationConflict, type ProcessHandle } from "../../compute/contract/index.ts";
import { SimulatedProvider, type SimulatedTrees } from "../../compute/engine/simulated.ts";
import { commands, shellService } from "../../compute/engine/commands.ts";
import { example } from "./environment-machine.ts";
import { localSprites, request as spriteRequest, until } from "./local-sprites.ts";
import { grant, fixtures } from "../native/fixture.ts";

const answer = (requestId: string | null | undefined, allow = true) => {
  assert.ok(requestId);
  return {
    kind: "answer",
    requestId,
    answer: { kind: "decision", allow },
  };
};
test("Pi receives the standing instructions alongside the tool policy after restart", async (t) => {
  const fake = fauxProvider();
  const prompts: string[] = [];
  fake.setResponses(
    [1, 2].map(() => ({ messages }) => {
      prompts.push(JSON.stringify(messages.filter((m) => m.role === "system")));
      return fauxAssistantMessage("ready");
    }),
  );
  const c = await open(t, fixtures, { ...grant(), provider: fake.provider }, "Review build logs.");
  await c.submit("1", "hello");
  await c.wait("turnEnded");
  await c.restart();
  await c.submit("2", "again");
  await c.wait("turnEnded", 2);
  assert.equal(prompts.length, 2);
  for (const prompt of prompts) {
    assert.match(prompt, /Use Weave tools/);
    assert.match(prompt, /Review build logs/);
  }
  assert.ok(!JSON.stringify(c.events()).includes("Review build logs"));
});

test("moves retain the original target through restart and queue drain", async (t) => {
  const c = await open(t);
  await c.thread.setHome("a");
  const accepted = await c.submit("1", "run build");
  const proposal = await c.wait("toolProposed");
  await c.submit("2", "read notes");
  await c.thread.setHome("b");
  await c.restart();
  await c.command("approve", "1", answer(proposal.approvalId));
  await c.wait("turnEnded", 2);
  if (process.env.WEAVE_TEST_TRACE) {
    const records = c.frames
      .filter((f) => ["entry", "state"].includes(f.kind))
      .map((body) => JSON.stringify(c.frame(body)));
    await writeFile(process.env.WEAVE_TEST_TRACE + ".local", records.join("\n") + "\n", { flag: "wx" });
  }
  assert.deepEqual(await c.submit("1", "run build"), accepted);
  assert.equal((await c.submit("1", "other")).reason, "keyConflict");
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "assistant")
      .map((e) => e.text),
    ["Received a build", "Received b"],
  );
});

const texts = (c: Awaited<ReturnType<typeof open>>) =>
  c
    .events()
    .filter((e) => e.kind === "assistant")
    .map((e) => e.text);

test("a file-only Thread can reopen with a Computer and return to direct files", async (t) => {
  let enabled = false;
  const client = await open(t, (sql, atomic) => {
    const { compute, ...services } = fixtures(sql, atomic);
    return enabled ? { ...services, compute } : services;
  });
  await client.thread.grantTree("a");
  await client.submit("read", "read notes");
  await client.wait("turnEnded");
  enabled = true;
  await client.restart();
  await client.thread.setHome("a");
  await client.submit("run", "run build");
  const proposal = await client.wait("toolProposed", 2);
  assert.equal(proposal.tool, "weave_shell");
  await client.command("allow", "run", answer(proposal.approvalId));
  await client.wait("turnEnded", 2);
  enabled = false;
  await client.restart();
  await client.thread.sessionEnded("a");
  await client.submit("again", "read notes");
  await client.wait("turnEnded", 3);
  assert.equal((await client.wait("toolProposed", 3)).tool, "weave_read");
});

test("no implicit directory, file-only Sessions, explicit trees, detachment and Close Thread", async (t) => {
  const c = await open(t);
  await c.submit("1", "hello");
  await c.submit("2", "read notes");
  await c.wait("turnEnded", 2);
  await c.thread.setHome("files");
  await c.submit("3", "read notes");
  await c.submit("4", "run build");
  await c.wait("turnEnded", 4);
  await c.thread.sessionEnded("files");
  await c.submit("5", "read notes");
  await c.wait("turnEnded", 5);
  await c.thread.grantTree("b");
  await c.restart();
  await c.submit("6", "read notes");
  await c.wait("turnEnded", 6);
  assert.deepEqual(texts(c), [
    "Echo hello",
    "Received Select a working tree first",
    "Received a",
    "Received Select a compute policy first",
    "Received Select a working tree first",
    "Received b",
  ]);
  await c.submit("7", "ask continue?");
  await c.wait("question");
  await c.submit("8", "later");
  await c.thread.closeThread();
  assert.equal((await c.wait("turnEnded", 7)).outcome.kind, "cancelled");
  await c.restart();
  assert.equal((await c.submit("9", "later")).reason, "forbidden");
  assert.equal(c.events().filter((e) => e.kind === "input").length, 7);
});

test("question survives detachment and restart, only first answer wins", async (t) => {
  const c = await open(t);
  await c.thread.setHome("a");
  await c.submit("a", "ask ready?");
  const { requestId } = await c.wait("question");
  await c.thread.sessionEnded("a");
  await c.restart();
  assert.equal((await c.command("bad", "a", answer(requestId))).reason, "invalid");
  const act = { kind: "answer", requestId, answer: { kind: "text", text: "yes" } };
  const [first, late] = await Promise.all([c.command("ok", "a", act), c.command("late", "a", act)]);
  assert.equal(first.kind, "accepted");
  assert.ok(["requestClosed", "staleTurn"].includes(late.reason!));
  await c.wait("turnEnded");
  assert.deepEqual(texts(c), ["Received yes"]);
  assert.deepEqual(await c.command("ok", "a", act), first);
});

test("steer the parked turn, remove a queued turn and never redirect a stale steer", async (t) => {
  const c = await open(t);
  await c.submit("a", "ask ready?");
  const { requestId } = await c.wait("question");
  await c.submit("b", "skip");
  await c.command("remove", "b", { kind: "cancel" });
  const steer = { ...prompt("new input"), kind: "steer" };
  assert.equal((await c.command("steer", "a", steer)).kind, "accepted");
  await c.command("ok", "a", { kind: "answer", requestId, answer: { kind: "text", text: "yes" } });
  await c.wait("turnEnded");
  assert.deepEqual(texts(c), ["Echo new input"]);
  assert.equal((await c.command("late", "a", steer)).reason, "staleTurn");
});

test("publish only after command exit, retry publication across restart without re-execution", async (t) => {
  let runs = 0,
    uploads = 0;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    const { start, publish } = svc.compute;
    svc.compute.start = (op) => {
      runs++;
      return start(op);
    };
    svc.compute.publish = (op) => {
      uploads++;
      return publish!(op);
    };
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "edit changed");
  await c.command("edit", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("turnEnded");
  assert.equal(runs, 0);
  await c.submit("2", "run retry");
  await c.submit("3", "read notes");
  await c.command("run", "2", answer((await c.wait("toolProposed", 2)).approvalId));
  for (let i = 0; i < 100 && !uploads; i++) await delay(10);
  assert.equal(uploads, 1);
  await c.restart();
  await c.wait("turnEnded", 3);
  assert.equal(runs, 1);
  assert.equal(uploads, 2);
  assert.deepEqual(texts(c), ["Received Revision 2", "Received changed retry", "Received changed retry"]);
});

test("a changed revision refuses the original approval and never uses the new home", async (t) => {
  let change!: () => void;
  const c = await open(t, (sql, atomic) => {
    change = () => sql("UPDATE trees SET revision=revision+1 WHERE id='a'");
    return fixtures(sql, atomic);
  });
  await c.thread.setHome("a");
  await c.submit("1", "run build");
  const { approvalId } = await c.wait("toolProposed");
  await c.thread.setHome("b");
  change();
  await c.command("yes", "1", answer(approvalId));
  assert.equal((await c.wait("toolEnded")).outcome, "failed");
  await c.wait("turnEnded");
  assert.deepEqual(texts(c), ["Received Stale revision"]);
});

test("lost reply reconciles the original key once or reports uncertainty", async (t) => {
  let started: string | undefined, checked: string | undefined;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    svc.compute.start = (op) => {
      assert.equal(started, undefined);
      started = op.key;
      return new Promise<never>(() => {});
    };
    svc.compute.reconcile = (op) => {
      checked = op.key;
      return null;
    };
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "run build");
  await c.command("yes", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("toolStarted");
  await c.restart();
  assert.equal((await c.wait("toolEnded")).outcome, "unknown");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "failed");
  assert.ok(started);
  assert.equal(started, checked);
  await c.restart();
  assert.equal(c.events().filter((e) => e.kind === "toolStarted").length, 1);
});

test("MCP is gated, denial never starts a call, attachments and forged context fail closed", async (t) => {
  const c = await open(t);
  assert.equal((await c.command("bad", "x", { ...prompt("test"), home: "a" })).reason, "invalid");
  assert.equal(
    (
      await c.command("bad", "x", {
        kind: "submit",
        prompt: [{ kind: "attachment", id: "a", mediaType: "text/plain" }],
      })
    ).reason,
    "invalid",
  );
  await c.submit("1", "mcp test");
  await c.command("deny", "1", answer((await c.wait("toolProposed")).approvalId, false));
  await c.submit("2", "mcp test");
  await c.command("ok", "2", answer((await c.wait("toolProposed", 2)).approvalId));
  await c.wait("turnEnded", 2);
  assert.equal(c.events().filter((e) => e.kind === "toolStarted").length, 1);
  assert.deepEqual(texts(c), ["Received Permission denied", "Received tools/call test"]);
  await c.send({ kind: "attach", after: { generation: "old", entryId: 0 } });
  assert.equal(c.frames.at(-1)?.kind, "resetRequired");
});

test("parked deadline recovers without a Session", async (t) => {
  const c = await open(t);
  await c.submit("1", "sleep " + new Date(Date.now() + 450).toISOString());
  await delay(90);
  await c.restart();
  await c.wait("turnEnded");
  assert.deepEqual(texts(c), ["Received Deadline reached"]);
});

test("publish partial text before completion without echoing the committed prefix", async (t) => {
  const c = await open(t, fixtures, grant({ tokensPerSecond: 24, tokenSize: { min: 1, max: 1 } }));
  await c.submit("1", "a deliberately slow response");
  for (let i = 0; i < 200 && !c.frames.some((f) => f.kind === "state" && f.partial); i++) await delay(5);
  assert.ok(c.frames.some((f) => f.kind === "state" && f.partial));
  assert.equal(
    c.events().some((e) => e.kind === "turnEnded"),
    false,
  );
  assert.equal((await c.wait("turnEnded")).outcome.kind, "completed");
  assert.equal(texts(c).join(""), "Echo a deliberately slow response");
  assert.equal(texts(c).length, 1);
  await c.send({ kind: "attach", after: c.frames.findLast((f) => f.kind === "state")!.head });
  assert.equal(c.latest("state").partial, "");
});

test("a revoked original grant never dispatches after a move", async (t) => {
  let attempts = 0;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    svc.compute.authorized = () => false;
    svc.compute.start = () => {
      attempts++;
      return undefined;
    };
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "run build");
  const { approvalId } = await c.wait("toolProposed");
  await c.thread.setHome("b");
  await c.command("yes", "1", answer(approvalId));
  await c.wait("turnEnded");
  assert.equal(attempts, 0);
  assert.deepEqual(texts(c), ["Received Original grant unavailable"]);
});

test("two authorities share a Session's provider with independent histories", async (t) => {
  let shared: Services;
  const a = await open(t, (sql, atomic) => (shared = fixtures(sql, atomic)));
  const b = await open(t, () => shared);
  for (const c of [a, b]) await c.thread.setHome("a");
  await a.submit("1", "edit shared");
  await a.command("ok", "1", answer((await a.wait("toolProposed")).approvalId));
  await a.wait("turnEnded");
  await b.submit("1", "read notes");
  await b.wait("turnEnded");
  assert.deepEqual(texts(b), ["Received shared"]);
  for (const c of [a, b]) {
    await c.thread.sessionEnded("a");
    await c.submit("2", "hello");
    await c.wait("turnEnded", 2);
    await c.submit("3", "read notes");
    await c.wait("turnEnded", 3);
    assert.equal(texts(c).at(-1), "Received Select a working tree first");
  }
});

test("the request limit survives eviction and billing never falls back", async (t) => {
  const model = grant();
  model.settings.requests = 1;
  const c = await open(t, fixtures, model);
  await c.submit("1", "ask continue?");
  const { requestId } = await c.wait("question");
  await c.restart();
  await c.command("yes", "1", { kind: "answer", requestId, answer: { kind: "text", text: "yes" } });
  assert.deepEqual((await c.wait("turnEnded")).outcome, {
    kind: "failed",
    message: "Request limit reached.",
  });
  for (const placement of ["local", "worker"] as const) {
    assert.throws(() => configure({ ...grant(), apiKey: "unexpected" }, placement), /Unsupported/);
    const unsupported = grant();
    unsupported.settings.billing = "subscription";
    assert.throws(() => configure(unsupported, placement), /Unsupported/);
  }
});

test("a recovered command receipt completes publication without a second command", async (t) => {
  let starts = 0;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    const start = svc.compute.start;
    svc.compute.start = (op) => {
      starts++;
      start(op);
      return new Promise<never>(() => {});
    };
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "run build");
  await c.command("yes", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("toolStarted");
  await c.restart();
  await c.wait("turnEnded");
  assert.equal(starts, 1);
  assert.deepEqual(texts(c), ["Received a build"]);
});

test("cancel drains a started command on the original target even after a move", async (t) => {
  const receipt = Promise.withResolvers<Receipt>();
  let target!: Target;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    svc.compute.start = async (op) => {
      target = op.target;
      return receipt.promise;
    };
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "run build");
  await c.command("allow", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.thread.setHome("b");
  await c.command("cancel", "1", { kind: "cancel" });
  assert.equal(target.tree, "a");
  assert.equal(
    c.events().some((e) => e.kind === "turnEnded"),
    false,
  );
  receipt.resolve({ state: "succeeded", text: "finished" });
  assert.equal((await c.wait("toolEnded")).outcome, "succeeded");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "cancelled");
});

test("the tree provider receives the last acknowledged revision without leasing compute for files", async (t) => {
  const seen: [string, number | undefined][] = [];
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    for (const service of [svc.files, svc.compute]) {
      const { resolve } = service;
      service.resolve = (context) => {
        seen.push([context.name, context.minimumRevision]);
        return resolve(context);
      };
    }
    return svc;
  });
  await c.thread.setHome("a");
  await c.submit("1", "edit changed");
  await c.command("edit", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("turnEnded");
  await c.restart();
  await c.submit("2", "run next");
  await c.command("do", "2", answer((await c.wait("toolProposed", 2)).approvalId));
  await c.submit("3", "read notes");
  await c.wait("turnEnded", 3);
  assert.deepEqual(seen, [
    ["weave_edit", undefined],
    ["weave_shell", 2],
    ["weave_read", 3],
  ]);
});

test("cancelling a parked run keeps its follow-up and discards the targeted steer", async (t) => {
  const c = await open(t);
  await c.submit("1", "ask ready?");
  const { requestId } = await c.wait("question");
  await c.submit("2", "next");
  await c.command("s", "1", { ...prompt("discard me"), kind: "steer" });
  assert.deepEqual(
    c.latest("state").queued.map((q) => q.kind),
    ["input", "steer"],
  );
  const cancel = await c.command("stop", "1", { kind: "cancel" });
  assert.equal(cancel.kind, "accepted");
  assert.equal((await c.wait("turnEnded")).outcome.kind, "cancelled");
  assert.equal((await c.wait("turnEnded", 2)).outcome.kind, "completed");
  await c.restart();
  assert.deepEqual(texts(c), ["Echo next"]);
  assert.deepEqual(await c.command("stop", "1", { kind: "cancel" }), cancel);
  assert.equal((await c.command("late", "1", answer(requestId))).reason, "staleTurn");
  assert.equal(c.frames.findLast((f) => f.kind === "state")!.pending, null);
});

test("a cursor skips private entries, and reconnect replaces live text without replaying it", async (t) => {
  const c = await open(t, fixtures, grant({ tokensPerSecond: 24, tokenSize: { min: 1, max: 1 } }));
  await c.submit("a", "slow stream on reconnect");
  for (let i = 0; i < 200 && !c.frames.some((f) => f.kind === "state" && f.partial); i++) await delay(5);
  const { head } = c.frames.find((f): f is Snapshot => f.kind === "state" && !!f.partial)!;
  const pos = c.frames.length;
  await c.send({ kind: "attach", after: head });
  const fresh = c.frames.slice(pos);
  assert.equal(fresh.length, 1);
  assert.equal(fresh[0].kind, "state");
  assert.ok(fresh[0].partial);
  await c.wait("turnEnded");
  await c.restart();
  assert.deepEqual(texts(c), ["Echo slow stream on reconnect"]);
  assert.equal(c.frames.filter((f) => f.kind === "state")!.length, 1);
  assert.equal(c.latest("state").partial, "");
  assert.ok(!c.frames.some((f) => f.kind === "entry" && (f.item.kind as string) === "textDelta"));
  await c.send({ kind: "command", generation: "foreign", turnId: "b", key: "b", action: prompt("never") });
  assert.equal(c.latest("rejected").reason, "staleGeneration");
  await c.send({ kind: "attach", after: { ...head, entryId: Number.MAX_SAFE_INTEGER } });
  assert.equal(c.frames.at(-1)?.kind, "resetRequired");
});

test("history is read from Pi across page boundaries, with no native journal tables", async (t) => {
  const c = await open(t, (sql, atomic) => {
    const forbidden = sql(
      "SELECT name FROM sqlite_master WHERE name IN ('events','turns','intents','native')",
    );
    assert.deepEqual(forbidden, []);
    return fixtures(sql, atomic);
  });
  for (let i = 1; i <= 24; i++) {
    await c.submit(String(i), "part " + i);
    await c.wait("turnEnded", i);
  }
  const items = c.events();
  assert.equal(items.length, 72);
  await c.restart();
  assert.deepEqual(c.events(), items);
  assert.equal(c.frames[16].kind, "entry");
  const cursor = c.frames[16].cursor;
  c.frames.length = 0;
  await c.send({ kind: "attach", after: cursor });
  assert.deepEqual(c.events(), items.slice(17));
});

test("a steer during final generation keeps its turn and budget ahead of queued work", async (t) => {
  const c = await open(t, fixtures, grant({ tokensPerSecond: 24, tokenSize: { min: 1, max: 1 } }));
  await c.submit("a", "original response");
  await c.submit("b", "next");
  assert.equal((await c.command("steer", "a", { ...prompt("redirect"), kind: "steer" })).kind, "accepted");
  await c.wait("turnEnded", 2);
  assert.deepEqual(texts(c), ["Echo original response", "Echo redirect", "Echo next"]);
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "turnEnded")
      .map((e) => e.turnId),
    ["a", "b"],
  );
});

test("a final-boundary steer cannot reset the per-turn request limit", async (t) => {
  const model = grant({ tokensPerSecond: 24, tokenSize: { min: 1, max: 1 } });
  model.settings.requests = 1;
  const c = await open(t, fixtures, model);
  await c.submit("a", "original response");
  await c.command("steer", "a", { ...prompt("more"), kind: "steer" });
  assert.deepEqual((await c.wait("turnEnded")).outcome, {
    kind: "failed",
    message: "Request limit reached.",
  });
  assert.deepEqual(texts(c), ["Echo original response"]);
});

test("v1 storage and wire frames cannot silently join a v2 Thread", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "native-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "native.sqlite"), "legacy");
  await assert.rejects(
    local(dir, { threadId: "legacy", grant: grant(), services: fixtures, background() {}, broadcast() {} }),
    /v1 is read-only/,
  );
  const c = await open(t);
  await assert.rejects(
    c.thread.receive(
      { ...c.frame({ kind: "attach" }), protocol: "weave.thread.v1" },
      { send() {}, attach() {} },
    ),
    /Invalid envelope/,
  );
});

test("the v2 envelope rejects extra fields and unsafe cursors before admission", async (t) => {
  const c = await open(t);
  const { head } = c.latest("state");
  for (const entryId of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(c.send({ kind: "attach", after: { ...head, entryId } }), /Invalid/);
  }
  await assert.rejects(c.send({ kind: "attach", after: { ...head, secret: true } }), /Invalid/);
  await assert.rejects(
    c.send({
      kind: "command",
      generation: head.generation,
      turnId: "t",
      key: "k",
      action: prompt("hello"),
      home: "other",
    }),
    /Invalid/,
  );
  // Valid envelopes still get a command receipt even for malformed content.
  for (const action of [
    null,
    { kind: "cancel", extra: 1 },
    { kind: "submit", prompt: [{ kind: "text", text: "hello", extra: true }] },
  ]) {
    assert.equal((await c.command("k", "t", action)).reason, "invalid");
  }
  assert.deepEqual(c.events(), []);
  assert.equal((await c.command("k", "t", prompt("hello"))).kind, "accepted");
  await c.wait("turnEnded");
});

test("Pi discovers its own scope without compute and cannot decide approvals", async (t) => {
  const c = await open(t);
  await c.submit("1", "api api.list");
  await c.submit("2", "api whoami");
  await c.submit("3", "api thread.decide");
  await c.wait("turnEnded", 3);
  const [list, identity, denied] = texts(c);
  assert.deepEqual(
    JSON.parse(list.slice(9)).map((op: { name: string }) => op.name),
    ["whoami", "thread.list"],
  );
  assert.deepEqual(JSON.parse(identity.slice(9)), {
    caller: "agent",
    threadId: c.frame({}).threadId,
    turnId: "2",
    home: null,
  });
  assert.equal(denied, "Received Operation unavailable");
  assert.equal(
    c.events().some((e) => e.kind === "toolStarted"),
    false,
  );
});

test("owner commands cannot be forged by an attached view and home changes replace live state", async (t) => {
  const c = await open(t);
  const head = c.latest("state").head;
  const move = {
    kind: "manage",
    key: "move",
    generation: head.generation,
    change: { kind: "setHome", sessionId: "a" },
  };
  await c.send(move);
  assert.equal(c.latest("rejected").reason, "forbidden");
  await assert.rejects(c.send({ ...move, owner: true }), /Invalid envelope/);
  await c.thread.setHome("a");
  assert.equal(c.latest("state").home, "a");
  await c.thread.sessionEnded("a");
  assert.equal(c.latest("state").home, null);
  assert.deepEqual(c.latest("state").head, head);
  await c.submit("1", "still here");
  assert.equal((await c.wait("assistant")).text, "Echo still here");
});

test("Pi reconciles a lost spawn reply and retries only publication after a move and restart", async (t) => {
  let starts = 0;
  let uploads = 0;
  let acquisitions = 0;
  let trees: SimulatedTrees;
  let lastRead: number | undefined;
  const placement = {
    computer: "linux",
    environment: { id: "test", version: "v1" },
    profile: { id: "small", trust: "personal", requires: { os: "linux" } },
  };
  const provider = new SimulatedProvider({
    read: (id) => trees.read(id),
    publish: (id, base, text) => trees.publish(id, base, text),
  });
  provider.register(
    {
      id: "linux",
      lifetime: "managed",
      capabilities: { os: "linux", arch: "arm64", tools: [] },
    },
    { ...placement, tree: "a" },
  );
  const acquire = provider.acquire.bind(provider);
  provider.acquire = (request) => {
    acquisitions++;
    return acquire(request);
  };
  const spawn = provider.spawn.bind(provider);
  let process: ProcessHandle | undefined;
  provider.spawn = async (lease) => {
    starts++;
    process = await spawn(lease);
    provider.edit(process, provider.inspectRun(process).text + " + generated");
    provider.emit(process, { stream: "stderr", bytes: new TextEncoder().encode("test failed") });
    provider.exit(process, 1);
    throw Error("Lost spawn acknowledgement");
  };
  const c = await open(t, (sql, atomic) => {
    const services = fixtures(sql, atomic);
    trees = {
      read(id) {
        const row = sql("SELECT revision, notes FROM trees WHERE id=?", id)[0];
        return { revision: Number(row.revision), text: String(row.notes) };
      },
      publish(id, base, text) {
        if (++uploads === 1) throw Error("Upload offline");
        return atomic(() => {
          if (trees.read(id).revision !== base) throw new PublicationConflict("Conflict");
          sql("UPDATE trees SET notes=?,revision=revision+1 WHERE id=?", text, id);
          return base + 1;
        });
      },
    };
    const resolve = services.compute.resolve;
    const file = services.files.resolve;
    services.files.resolve = (request) => {
      lastRead = request.minimumRevision;
      return file(request);
    };
    services.compute = {
      ...services.compute,
      ...commands(provider),
      resolve(request) {
        const original = resolve(request);
        return original && { ...original, placement };
      },
    };
    return services;
  });
  await c.thread.setHome("a");
  await c.submit("1", "edit patch");
  await c.command("edit", "1", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("turnEnded");
  await c.submit("2", "search patch");
  await c.wait("turnEnded", 2);
  await c.submit("3", "run check");
  const approval = (await c.wait("toolProposed", 3)).approvalId;
  await c.thread.setHome("b");
  await c.restart();
  assert.equal(acquisitions, 0);
  await c.command("run", "3", answer(approval));
  for (let i = 0; i < 200 && !uploads; i++) await delay(10);
  assert.equal(uploads, 1);
  assert.ok(process);
  const { execution } = provider.inspectRun(process);
  assert.equal(execution.tree, "a");
  assert.equal(execution.revision, 2);
  assert.deepEqual(execution.program, { mode: "command", command: "check" });
  assert.ok(await provider.inspect("linux"));
  await c.restart();
  await c.wait("turnEnded", 3);
  assert.equal((await c.wait("toolEnded", 3)).outcome, "failed");
  assert.equal(texts(c).at(-1), "Received Exit 1\ntest failed");
  assert.equal(await provider.inspect("linux"), null);
  await c.thread.setHome("a");
  await c.submit("4", "read notes");
  await c.wait("turnEnded", 4);
  assert.equal(lastRead, 3);
  assert.equal(texts(c).at(-1), "Received patch + generated");
  assert.deepEqual({ acquisitions, starts, uploads }, { acquisitions: 1, starts: 1, uploads: 2 });
});

test("Pi pins the resolved Environment before approval and refuses a changed setup on recovery", async (t) => {
  const { tree, revision } = spriteRequest;
  const original = example(tree);
  const changed = example(tree, "echo different-project-setup");
  const first = await localSprites(t, 60000, original);
  const second = await localSprites(t, 60000, changed);
  let selected = first;
  const c = await open(t, (sql, atomic) => {
    const services = fixtures(sql, atomic);
    sql("UPDATE trees SET revision=? WHERE id=?", revision, tree);
    services.session = () => ({ tree, environment: original.environment.id, compute: "small" });
    services.compute = shellService(selected.provider, services.compute);
    return services;
  });
  await c.thread.setHome(tree);
  await c.submit("first", "run check");
  const pending = await c.wait("toolProposed");
  assert.ok(pending.summary.includes(original.environment.version));
  assert.equal(first.state.creates, 0);
  selected = second;
  await c.restart();
  await c.command("stale", "first", answer(pending.approvalId));
  await c.wait("turnEnded");
  assert.equal((await c.wait("toolEnded")).outcome, "failed");
  assert.equal(first.state.creates + second.state.creates, 0);
  await c.submit("second", "run check");
  const fresh = await c.wait("toolProposed", 2);
  assert.ok(fresh.summary.includes(changed.environment.version));
  assert.equal(second.state.creates, 0);
  await c.command("approved", "second", answer(fresh.approvalId));
  await until(() => second.state.input.length === 1);
  assert.equal(second.state.preparations.length, 2);
  assert.match(second.state.preparations[0].stdin, /different-project-setup/);
  second.state.socket!.send(Buffer.from([3, 0]));
  await c.wait("turnEnded", 2);
  assert.equal((await c.wait("toolEnded", 2)).outcome, "succeeded");
  assert.doesNotMatch(
    JSON.stringify(c.frames),
    /different-project-setup|CANARY|local-test-token|private-sprite/,
  );
});

test("Pi runs approved shell work through the local Sprites transport without exposing provider identity", async (t) => {
  const { provider, state } = await localSprites(t);
  const { computer, environment, profile, tree, revision } = spriteRequest;
  const c = await open(t, (sql, atomic) => {
    const services = fixtures(sql, atomic);
    sql("UPDATE trees SET revision=? WHERE id=?", revision, tree);
    const resolve = services.compute.resolve;
    services.compute = {
      ...services.compute,
      ...commands(provider),
      resolve(request) {
        const target = resolve(request);
        return target && { ...target, placement: { computer, environment, profile } };
      },
    };
    return services;
  });
  await c.thread.setHome(tree);
  await c.submit("1", "run check");
  const approval = (await c.wait("toolProposed")).approvalId;
  assert.equal(state.creates, 0);
  await c.command("run", "1", answer(approval));
  await until(() => state.input.length === 1);
  assert.deepEqual(state.exec[0].searchParams.getAll("cmd").slice(-3), ["/bin/bash", "-c", "check"]);
  state.socket!.send(Buffer.from([1, 111, 107]));
  state.socket!.send(Buffer.from([3, 0]));
  await c.wait("turnEnded");
  assert.equal(texts(c).at(-1), "Received ok");
  assert.equal(state.exec.length, 1);
  assert.equal(state.deletes, 1);
  assert.doesNotMatch(JSON.stringify(c.frames), /private-sprite|abc123|local-test-token|127\.0\.0\.1/);
});

test("cancelling a pending file revision lookup cannot delay or approve the next turn", async (t) => {
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<{ revision: number; revisionId: string }>();
  let pins = 0;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    svc.files.pin = async () => {
      if (++pins === 1) {
        started.resolve();
        return delayed.promise;
      }
      return { revision: 1, revisionId: "another" };
    };
    return svc;
  });
  await c.thread.grantTree("a");
  await c.submit("1", "edit cancelled");
  await started.promise;
  await c.command("stop", "1", { kind: "cancel" });
  assert.equal((await c.wait("turnEnded")).outcome.kind, "cancelled");
  await c.submit("2", "read notes");
  await c.wait("turnEnded", 2);
  delayed.resolve({ revision: 1, revisionId: "old" });
  await c.thread.wake();
  assert.deepEqual(texts(c), ["Received a"]);
  assert.deepEqual(
    c
      .events()
      .filter((e) => e.kind === "toolProposed")
      .map((e) => e.tool),
    ["weave_read"],
  );
});

test("file operations survive eviction during lookup and suppress approvals for stale model edits", async (t) => {
  const started = Promise.withResolvers<void>();
  const delayed = Promise.withResolvers<{ revision: number; revisionId: string }>();
  let pins = 0;
  const c = await open(t, (sql, atomic) => {
    const svc = fixtures(sql, atomic);
    svc.files.pin = async (target) => {
      assert.equal(target.tree, "a");
      if (++pins === 1) {
        started.resolve();
        return delayed.promise;
      }
      if (pins === 4) throw Error("private storage error");
      return { revision: pins - 1, revisionId: "opaque" };
    };
    return svc;
  });
  await c.thread.grantTree("a");
  await c.submit("1", "read notes");
  await started.promise;
  await c.thread.grantTree("b");
  await c.restart();
  delayed.resolve({ revision: 1, revisionId: "original" });
  await c.wait("turnEnded");
  await c.thread.grantTree("a");
  await c.submit("2", "edit ignore");
  await c.wait("turnEnded", 2);
  await c.submit("3", "edit offline");
  await c.wait("turnEnded", 3);
  assert.equal(texts(c)[0], "Received a");
  assert.match(texts(c)[1], /changed/);
  assert.match(texts(c)[2], /unavailable/);
  assert.equal(c.events().filter((e) => e.kind === "toolProposed").length, 1);
});
