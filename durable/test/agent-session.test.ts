import assert from "node:assert/strict";
import { writeFileSync, chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { stripTerminalSequences, type Terminal } from "@earendil-works/pi-tui";
import sharp from "sharp";
import { screen } from "../agent/tui.ts";
import { describe, safe } from "../agent/presentation.ts";
import type { Action, Body, Item } from "../../protocol/thread/v2.ts";
import type { InferenceState } from "../native/types.ts";
import type { Batch, State, Transcript } from "../ag-ui/transcript.ts";
import { localDrafts } from "../agent/drafts.ts";
import { ThreadSession, type ImageReader, type Port, type Route } from "../agent/session.ts";
import { fingerprint } from "../../compute/canonical.ts";

const owner = crypto.randomUUID();
const id = "wt-d_example";
const generation = crypto.randomUUID();
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "weave-drafts-"));
  const store = () => localDrafts(directory, owner, id);
  const commands: { turnId: string; action: Action; key: string; queuedOnly: boolean }[] = [];
  let preferences: InferenceState = { revision: 0, current: { model: "faux-1", effort: "high" } };
  let sent: (reply: Body) => void;
  let view: Transcript;
  let seq = 0;
  let head: State = {
    kind: "state",
    head: { generation, entryId: 0 },
    active: null,
    queued: [],
    closed: false,
    pending: null,
    home: null,
    partial: "",
  };
  const entries: Body[] = [];
  function batch(changes: Item[], patch: Partial<State> = {}) {
    for (const item of changes) {
      const body: Body = { kind: "entry", cursor: { generation, entryId: ++seq }, item };
      entries.push(body);
      sent(body);
    }
    head = { ...head, ...patch, head: { generation, entryId: seq } };
    sent(head);
  }
  const action = {
    drop: false,
    receipt: "accepted" as "accepted" | "missing",
    reject: false,
    attempts: 0,
  };
  const route: Route = {
    owner,
    async open() {
      action.attempts++;
      const disconnected = Promise.withResolvers<void>();
      const port: Port = {
        async modelOptions() {
          return {
            generation,
            ...preferences,
            models: [
              { model: "faux-1", efforts: ["medium", "high", "max"] },
              { model: "faux-2", efforts: ["low", "medium"] },
            ],
          };
        },
        async chooseModel(gen, revision, choice) {
          assert.equal(gen, generation);
          assert.equal(revision, preferences.revision);
          preferences = head.active
            ? { revision: revision + 1, current: preferences.current, next: choice }
            : { revision: revision + 1, current: choice };
          return preferences;
        },
        status: async () => ({
          owner,
          ready: true,
          configured: true,
          model: "faux-1",
          threads: 1,
          unhealthy: [],
          check: null,
        }),
        list: async () => [
          {
            id,
            updated: 0,
            activity: "idle",
            path: "/a/checkout",
            title: null,
            effort: "high",
            readOnly: false,
            yolo: true,
          },
        ],
        usage: async () => ({
          inference: preferences,
          models: {},
          reserved: 1,
          turn: head.active ? { id: head.active, spent: 27 } : null,
        }),
        done: disconnected.promise,
        close: () => disconnected.resolve(),
        async attach(transcript: Transcript, update?: (b: Batch) => void) {
          view = transcript;
          const attach = view.attach().body;
          assert.ok(attach.kind === "attach");
          const after = attach.after?.entryId ?? 0;
          sent = (body) => {
            const b = transcript.receive({ protocol: "weave.thread.v2", threadId: id, body });
            if (b) update?.(b);
          };
          for (const entry of entries.slice(after)) sent(entry);
          sent(head);
          return head;
        },
        async upload(_id, file, options) {
          if (file.data === undefined) assert.ok(options?.read?.(file.token, 0));
          options?.progress?.(1, 2);
          options?.signal?.throwIfAborted();
        },
        async command(turnId, value, key = "", queuedOnly = false) {
          commands.push({ turnId, action: value, key, queuedOnly });
          if (action.drop) {
            throw Error("Lost reply");
          }
          return action.reject ? { kind: "rejected", reason: "staleTurn", key } : { kind: "accepted", key };
        },
        async receipt(gen, key, hash) {
          assert.equal(gen, generation);
          const last = commands.at(-1)!;
          assert.equal(key, last.key);
          assert.equal(hash, await fingerprint({ turnId: last.turnId, action: last.action }));
          return action.receipt;
        },
        inspect: async () => null,
        review: async () => ({ tool: "weave_shell", args: { command: "echo test" }, revision: 1 }),
      };
      return port;
    },
  };
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  async function start() {
    const s = new ThreadSession(id, route, store());
    const ready = Promise.withResolvers<void>();
    s.changed = () => {
      if (s.connected) ready.resolve();
      if (s.notice === "Waiting for Weave Agent") ready.reject(Error(s.notice));
    };
    void s.start();
    t.after(() => s.detach());
    await ready.promise;
    assert.ok(s.connected);
    return s;
  }
  return { batch, commands, action, start, directory, store, route };
}

const input: Item = { kind: "input", turnId: "one", text: "task" };
const end: Item = { kind: "turnEnded", turnId: "one", outcome: { kind: "completed" } };
const proposal: Item = {
  kind: "toolProposed",
  turnId: "one",
  tool: "weave_shell",
  callId: "5",
  summary: "shell",
};

test("the quiet view promotes only the final reply, groups tool work and replays identically", async (t) => {
  const { batch, start } = fixture(t);
  const s = await start();
  batch([input, { kind: "assistant", text: "checking" }, proposal], { active: "one" });
  assert.equal(s.history.progress, "checking");
  batch([{ kind: "toolStarted", turnId: "one", callId: "5" }], { partial: "still working" });
  assert.equal(s.history.progress, "still working");
  assert.deepEqual(
    s.history.messages.map((m) => m.text),
    ["task"],
  );
  batch(
    [
      { kind: "toolEnded", callId: "5", turnId: "one", content: [], outcome: "succeeded" },
      { kind: "assistant", text: "finished" },
      end,
    ],
    { active: null, partial: "" },
  );
  assert.deepEqual(
    s.history.messages.map((m) => m.text),
    ["task", "finished"],
  );
  assert.equal(s.history.progress, "");
  assert.deepEqual(
    s.history.activity.map((a) => (a.kind === "progress" ? a.text : a.status)),
    ["checking", "succeeded"],
  );
  s.detach();
  assert.deepEqual((await start()).history, s.history);
});

test("routing stays bound to a turn, including when it ends while composing", async (t) => {
  const { batch, start, commands, action } = fixture(t);
  const s = await start();
  batch([input], { active: "one" });
  s.edit("steer me");
  await s.send();
  assert.equal(commands[0].action.kind, "steer");
  assert.equal(commands[0].turnId, "one");
  s.edit("next");
  s.toggleMode();
  await s.send();
  assert.equal(commands[1].action.kind, "submit");
  assert.notEqual(commands[1].turnId, "one");
  assert.equal(s.target.mode, "steer");
  s.edit("too late");
  batch([end], { active: null });
  await s.send();
  assert.equal(commands.length, 2);
  assert.equal(s.draft.message?.text, "too late");
  s.toggleMode();
  action.reject = true;
  await s.send();
  assert.equal(commands.length, 3);
  assert.equal(s.draft.message?.text, "too late");
  assert.match(s.notice, /staleTurn/);
});

test("answers never consume a message and a changed request cannot receive an old answer", async (t) => {
  const { batch, start, commands } = fixture(t);
  const s = await start();
  s.edit("unsent");
  batch([input, { kind: "question", requestId: "q", turnId: "one", question: "Where?" }], {
    active: "one",
    pending: "q",
  });
  const question = s.request!;
  s.edit("here", question.interrupt.id);
  assert.equal(s.draft.message?.text, "unsent");
  batch(
    [
      { kind: "answer", turnId: "one", requestId: "q", answer: { kind: "text", text: "there" } },
      { ...proposal, approvalId: "a" },
    ],
    { pending: "a" },
  );
  await s.answer(question);
  assert.equal(commands.length, 0);
  const approval = s.request!;
  await s.decide(approval, false);
  assert.deepEqual(commands[0].action, {
    kind: "answer",
    requestId: "a",
    answer: { kind: "decision", allow: false },
  });
  batch(
    [{ kind: "answer", turnId: "one", requestId: "a", answer: { kind: "decision", allow: false } }, end],
    { active: null, pending: null },
  );
  await s.decide(approval, true);
  assert.equal(commands.length, 1);
  assert.equal(s.draft.message?.text, "unsent");
  assert.equal(s.draft.answer?.text, "here");
});

for (const receipt of ["accepted", "missing"] as const) {
  test("recover " + receipt + " receipt across viewer exit without resending", async (t) => {
    const { start, action, commands } = fixture(t);
    const s = await start();
    s.edit("one time only");
    action.drop = true;
    action.receipt = receipt;
    await s.send();
    s.detach();
    const again = await start();
    if (receipt === "missing") {
      await again.send();
      assert.ok(again.draft.pending);
      again.acknowledgeUnconfirmed();
      assert.equal(again.draft.message?.text, "one time only");
    } else assert.equal(again.draft.message, undefined);
    assert.equal(again.draft.pending, undefined);
    assert.equal(commands.length, 1);
  });
}

test("drafts are private, revision checked and scoped to the installation and Thread", async (t) => {
  const { start, directory, store } = fixture(t);
  const s = await start();
  const second = await start();
  s.edit("private draft");
  second.edit("other");
  await second.send();
  assert.match(second.storageError, /Another view/);
  s.detach();
  const third = await start();
  assert.equal(third.draft.message?.text, "private draft");
  for (const [o, i] of [
    ["another", id],
    [owner, "different"],
  ]) {
    const other = localDrafts(directory, o, i);
    assert.deepEqual(other.read(), {});
    other.close();
  }
  assert.equal(statSync(join(directory, "drafts.sqlite")).mode & 0o777, 0o600);
  chmodSync(directory, 0o755);
  assert.throws(store, /private/);
});

async function terminal(t: TestContext, readImage?: ImageReader) {
  const f = fixture(t);
  const s = await f.start();
  const writes: string[] = [];
  let send!: (text: string) => void;
  let resize!: () => void;
  const noop = () => {};
  const tty = {
    start(input, change) {
      send = input;
      resize = change;
    },
    write: (text) => {
      writes.push(text);
    },
    columns: 84,
    rows: 16,
    kittyProtocolActive: false,
    stop: noop,
    drainInput: async () => {},
    moveBy: noop,
    hideCursor: noop,
    showCursor: noop,
    clearLine: noop,
    clearFromCursor: noop,
    clearScreen: noop,
    setTitle: noop,
    setProgress: noop,
    setProgramStatus: noop,
  } satisfies Terminal;
  const app = screen(s, tty, { project: "Weave · Pilot", location: "cloud", readImage });
  app.start();
  t.after(() => app.stop());
  const text = async () => {
    await delay(45);
    return app.ui
      .getScreenLines()
      .map((x) => stripTerminalSequences(x).trimEnd())
      .join("\n");
  };
  const type = (value: string) => {
    for (const k of value) send(k);
  };
  const size = (width: number, height: number) => {
    tty.columns = width;
    tty.rows = height;
    resize();
  };
  return { ...f, s, send, type, text, writes, app, size };
}

test("live Markdown grows in the chat and becomes one identical reply at completion", async (t) => {
  const { batch, text, type, s, size } = await terminal(t);
  size(84, 24);
  batch([input], { active: "one", partial: "# Rendering lab" });
  const start = await text();
  assert.match(start, /task\s+Weave\s+Rendering lab\s+● Working/);
  type("keep typing");
  const partial = "# Rendering lab\n\n**Online**\n\n```text\nCPU   ▓▓░";
  batch([], { partial });
  const growing = await text();
  assert.match(growing, /Weave\s+Rendering lab\s+Online[\s\S]*CPU   ▓▓░/);
  assert.doesNotMatch(growing, /\*\*|# Rendering|Working.*Rendering/);
  assert.match(growing, /keep typing/);
  const reply = partial + "\nRAM   ▓░░\n```\n\nDone";
  batch([], { partial: reply });
  const chat = (frame: string) => frame.split("●")[0];
  const live = chat(await text());
  assert.match(live, /RAM   ▓░░[\s\S]*Done/);
  batch([{ kind: "assistant", text: reply }], { partial: "" });
  assert.equal(chat(await text()), live);
  batch([end], { active: null });
  const complete = await text();
  assert.equal(chat(complete), live);
  assert.equal(complete.match(/Rendering lab/g)?.length, 1);
  assert.equal(s.draft.message?.text, "keep typing");
  assert.deepEqual(s.history.activity, []);
});

test("a failed turn keeps only its saved partial reply, labeled incomplete even on replay", async (t) => {
  const { batch, text, s, start, commands } = await terminal(t);
  batch([input], { active: "one", partial: "**Saved** plus transient text" });
  assert.match(await text(), /Saved plus transient text/);
  batch([{ kind: "assistant", text: "**Saved**" }], { partial: "" });
  batch([{ kind: "turnEnded", turnId: "one", outcome: { kind: "failed", message: "Model turn failed." } }], {
    active: null,
  });
  const frame = await text();
  assert.match(frame, /Weave · Incomplete\s+Saved\s+Attention\s+Model turn failed\./);
  assert.doesNotMatch(frame, /transient|\*\*/);
  assert.equal(frame.match(/Saved/g)?.length, 1);
  s.detach();
  assert.deepEqual((await start()).history, s.history);
  assert.equal(commands.length, 0);
});

test("the live reply follows output until scrolled back and drops interrupted text", async (t) => {
  const { batch, text, send, app, size } = await terminal(t);
  const partial = Array.from({ length: 35 }, (_, i) => "Line " + i).join("\n\n");
  batch([input], { active: "one", partial });
  assert.match(await text(), /Line 34/);
  send("\x1b[5~");
  const paused = await text();
  assert.equal(app.ui.isFollowingOutput, false);
  batch([], { partial: partial + "\n\nNew tail" });
  assert.equal(await text(), paused);
  send("\x1b[1;5F");
  assert.match(await text(), /New tail/);
  size(40, 14);
  assert.match(await text(), /New tail/);
  batch([{ kind: "turnEnded", turnId: "one", outcome: { kind: "cancelled" } }], {
    active: null,
    partial: "",
  });
  const frame = await text();
  assert.match(frame, /Stopped/);
  assert.doesNotMatch(frame, /Line 34|New tail/);
});

test("an update moves to Activity without appearing under a new question", async (t) => {
  const { batch, text, send } = await terminal(t);
  batch([input, { kind: "assistant", text: "Checking **options**" }, proposal], { active: "one" });
  assert.match(await text(), /Weave\s+Checking options\s+● Working/);
  batch([{ kind: "question", requestId: "q", turnId: "one", question: "Which one?" }], { pending: "q" });
  const question = await text();
  assert.match(question, /Which one\?/);
  assert.doesNotMatch(question, /Checking/);
  send("\x0f");
  assert.match(await text(), /Checking \*\*options\*\*/);
});

test("Pi viewport pins a multiline draft, switches between Activity and history and scrolls on resize", async (t) => {
  const { s, batch, send, type, text, size, app } = await terminal(t);
  batch([input, { kind: "assistant", text: "Checking the checkout" }, proposal], { active: "one" });
  type("hello");
  send("\n");
  send("\x1b[200~some text\nline 3\x1b[201~");
  assert.equal(s.draft.message?.text, "hello\nsome text\nline 3");
  const work = await text();
  assert.match(work, /Checking the checkout/);
  assert.match(work, /Steer/);
  assert.doesNotMatch(work, /shell/);
  send("\t");
  assert.equal(s.target.mode, "queue");
  send("\x0f");
  const activity = await text();
  assert.match(activity, /Activity/);
  assert.match(activity, /shell/);
  send("\x1b");
  batch(
    [
      { kind: "toolEnded", callId: "5", turnId: "one", content: [], outcome: "succeeded" },
      { kind: "assistant", text: Array.from({ length: 23 }, (_, n) => "Reply " + n).join("\n\n") },
      end,
    ],
    { active: null },
  );
  const reply = await text();
  assert.match(reply, /Reply 22/);
  assert.doesNotMatch(reply, /Checking the checkout/);
  send("\x1b[5~");
  await text();
  assert.equal(app.ui.isFollowingOutput, false);
  size(40, 14);
  const narrow = await text();
  assert.match(narrow, /hello/);
  assert.match(narrow, /line 3/);
  assert.match(narrow, /YOLO/);
  send("\x06");
  await text();
  assert.equal(app.ui.hasOverlay(), true);
  type("Reply");
  send("\r");
  send("\x1b");
  assert.equal(s.draft.message?.text, "hello\nsome text\nline 3");
  send("\x04");
  await app.done;
});

test("Pi slash menu accepts Tab, Ctrl+J inserts a newline and Enter steers", async (t) => {
  const { s, commands, send, type, batch, text } = await terminal(t);
  batch([input], { active: "one" });
  type("/ac");
  await text();
  send("\t");
  assert.equal(s.target.mode, "steer");
  assert.equal(s.draft.message?.text, "/activity");
  send("\r");
  assert.match(await text(), /Activity/);
  send("\x1b");
  type("follow");
  send("\n");
  type("up");
  send("\r");
  await text();
  assert.deepEqual(commands[0].action, { kind: "steer", prompt: [{ kind: "text", text: "follow\nup" }] });
  assert.equal(s.draft.message, undefined);
  type("next");
  send("\t");
  send("\r");
  await text();
  assert.equal(commands[1].action.kind, "submit");
  assert.equal(s.target.mode, "steer");
});

test("Pi chooses a compatible pair without sending input or losing a draft", async (t) => {
  const { s, commands, send, type, text, batch } = await terminal(t);
  type("/model");
  send("\r");
  assert.match(await text(), /faux-2/);
  send("\x1b[B");
  send("\r");
  assert.match(await text(), /Effort for faux-2/);
  assert.equal(s.current.model, "faux-1");
  send("\r");
  assert.match(await text(), /faux-2  ·  medium/);
  assert.equal(s.draft.message?.text, undefined);
  batch([input], { active: "one" });
  type("/effort low");
  send("\r");
  assert.match(await text(), /Next turn +faux-2 · low/);
  assert.equal(s.current.effort, "medium");
  type("keep this draft");
  send("\x1be");
  assert.match(await text(), /Effort for faux-2/);
  send("\x1b");
  assert.match(await text(), /keep this draft/);
  send("\x1bm");
  assert.match(await text(), /faux-1/);
  send("\x1b");
  assert.equal(s.draft.message?.text, "keep this draft");
  assert.equal(commands.length, 0);
});

test("a direct effort change is local to the Thread and invalid choices stay in the picker", async (t) => {
  const { s, commands, send, type, text } = await terminal(t);
  type("/effort max");
  send("\r");
  assert.match(await text(), /faux-1  ·  max/);
  type("/model unknown");
  send("\r");
  assert.match(await text(), /Unavailable model/);
  send("\x1b");
  assert.equal(s.current.effort, "max");
  assert.equal(commands.length, 0);
});

test("usage shows actual model calls without a countdown or output control", async (t) => {
  const { batch, text, type, send } = await terminal(t);
  batch([input], { active: "one" });
  assert.doesNotMatch(await text(), /requests? left/);
  type("/usage");
  send("\r");
  const usage = await text();
  assert.match(usage, /27 this turn/);
  assert.doesNotMatch(usage, /requests per turn|output tokens|Budget/);
  send("\x1b");
  type("/help");
  send("\r");
  assert.doesNotMatch(await text(), /\/output/);
});

test("Pi routes reviews and answers explicitly without interpreting the draft as either", async (t) => {
  const { batch, s, commands, send, type, text } = await terminal(t);
  batch([input], { active: "one" });
  type("keep this");
  batch([{ kind: "question", requestId: "q", turnId: "one", question: "Which one?" }], { pending: "q" });
  send("\x12");
  type("first");
  send("\r");
  await text();
  assert.deepEqual(commands[0].action, {
    kind: "answer",
    requestId: "q",
    answer: { kind: "text", text: "first" },
  });
  batch(
    [
      { kind: "answer", turnId: "one", requestId: "q", answer: { kind: "text", text: "first" } },
      { ...proposal, approvalId: "check" },
    ],
    { pending: "check" },
  );
  assert.match(await text(), /keep this/);
  send("\x12");
  assert.match(await text(), /echo test/);
  type("yes");
  send("\r");
  assert.equal(commands.length, 1);
  send("\x0e");
  await text();
  assert.deepEqual(commands[1].action, {
    kind: "answer",
    requestId: "check",
    answer: { kind: "decision", allow: false },
  });
  assert.equal(s.draft.message?.text, "keep this");
});

test("Activity shows the saved diff, escapes terminal controls and never replays history on exit", async (t) => {
  const { batch, text, writes, app } = await terminal(t);
  const payload = "\x1b]52;c;evil\x07\u202etest\x1b[2J";
  assert.doesNotMatch(safe(payload), /[\x1b\x07\u202e]/u);
  const diff = stripTerminalSequences(
    describe({ kind: "edit", path: "src/file", before: "old\n", after: "new\n" }),
  );
  assert.match(diff, /-old\n\+new/);
  const reply = payload + " [link](https://invalid.test)";
  batch([input], { active: "one", partial: reply });
  assert.match(await text(), /evil/);
  batch([{ kind: "assistant", text: reply }, end], { active: null, partial: "" });
  assert.match(await text(), /evil/);
  // Pi resets any open hyperlink at the end of each line.
  assert.doesNotMatch(writes.join(""), /\x1b\]52;c;evil|\x1b\]8;;https/);
  writes.length = 0;
  app.stop();
  assert.doesNotMatch(writes.join(""), /evil/);
});

test("a delayed acknowledgement preserves subsequent typing without a second submission", async (t) => {
  const { commands, start } = fixture(t);
  const s = await start();
  s.edit("sent");
  const reply = s.send();
  s.edit("sentnext draft");
  await reply;
  assert.deepEqual(commands[0].action, { kind: "submit", prompt: [{ kind: "text", text: "sent" }] });
  assert.equal(s.draft.message?.text, "next draft");
  assert.equal(commands.length, 1);
});

test("long Activity opens on the latest tool and stays separate from the chat viewport", async (t) => {
  const { batch, send, text } = await terminal(t);
  const calls: Item[] = [input];
  for (let i = 0; i < 30; i++) calls.push({ ...proposal, callId: String(i), summary: "check number " + i });
  batch(calls, { active: "one" });
  send("\x0f");
  assert.match(await text(), /› .*check number 29/);
  send("\x1b[A");
  send("\r");
  assert.match(await text(), /check number 28/);
  send("\x1b");
  send("\x1b");
  assert.doesNotMatch(await text(), /check number/);
});

test("an attachment stays local until a separate send and can be removed", async (t) => {
  const { s, commands, send, type, text } = await terminal(t);
  const dir = mkdtempSync(join(tmpdir(), "weave-attachment-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "sample.txt");
  writeFileSync(file, "sample");
  type("/attach " + file);
  send("\r");
  assert.match(await text(), /Attached.*sample.txt/);
  assert.equal(s.files[0]?.data, Buffer.from("sample").toString("base64"));
  assert.equal(commands.length, 0);
  const another = join(dir, "another file");
  writeFileSync(another, "more");
  type("/attach " + another);
  send("\r");
  assert.match(await text(), /Attached.*another file/);
  type("/files");
  send("\r");
  assert.match(await text(), /2  another file/);
  send("\x1b");
  type("/remove 1");
  send("\r");
  await text();
  assert.deepEqual(
    s.files.map((f) => f.name),
    ["another file"],
  );
  type("/remove");
  send("\r");
  await text();
  assert.equal(s.files.length, 0);
  assert.equal(commands.length, 0);
});

test("multiple draft snapshots survive source deletion, upload cancellation and reconnect", async (t) => {
  const { start, directory, commands, store } = fixture(t);
  const path = join(directory, "source");
  writeFileSync(path, "hello".repeat(90000));
  const s = await start();
  await s.stage(path);
  const token = s.files[0].token!;
  assert.ok(token);
  writeFileSync(path, "another");
  await s.stage(path);
  rmSync(path);
  s.edit("read both");
  s.detach();
  const again = await start();
  assert.equal(again.files.length, 2);
  assert.equal(again.files[0].token, token);
  again.changed = () => {
    if (again.transfer.includes("50%")) again.cancelTransfer();
  };
  await again.send();
  assert.equal(commands.length, 0);
  assert.equal(again.draft.pending, undefined);
  again.detach();
  const final = await start();
  assert.equal(final.files.length, 2);
  await final.send();
  assert.equal(final.files.length, 0);
  const submitted = commands[0].action;
  assert.equal(submitted.kind, "submit");
  assert.equal(submitted.prompt.length, 3);
  const d = store();
  assert.throws(() => d.part!(token, 0));
  d.close();
});

test("Ctrl+V stages images beside an edited draft, preserving text paste and the destination", async (t) => {
  const image = await sharp({ create: { width: 24, height: 10, channels: 3, background: "blue" } })
    .png()
    .toBuffer();
  let reads = 0;
  const { s, send, type, text, commands, batch, start } = await terminal(t, async () => {
    reads++;
    return image;
  });
  batch([input], { active: "one" });
  send("\t");
  type("compare ");
  send("\x1b[200~these\nscreens\x1b[201~");
  assert.equal(reads, 0);
  send("\x16");
  assert.match(await text(), /Screenshot 1\.png/);
  assert.equal(s.files[0].data, image.toString("base64"));
  send("\x16");
  await text();
  assert.equal(reads, 2);
  assert.deepEqual(
    s.files.map((f) => f.name),
    ["Screenshot 1.png", "Screenshot 2.png"],
  );
  assert.equal(s.draft.message?.text, "compare these\nscreens");
  assert.equal(s.target.mode, "queue");
  assert.equal(commands.length, 0);
  s.detach();
  const again = await start();
  assert.deepEqual(again.files, s.files);
  await again.send();
  const submitted = commands[0].action;
  assert.equal(submitted.kind, "submit");
  assert.equal(submitted.prompt.length, 3);
  assert.deepEqual(submitted.prompt[0], { kind: "text", text: "compare these\nscreens" });
  assert.equal(again.files.length, 0);
});

test("/paste stages a large image in private parts and clears only the command", async (t) => {
  const image = await sharp({
    create: {
      width: 300,
      height: 300,
      channels: 3,
      background: "white",
      noise: { type: "gaussian", mean: 128, sigma: 25 },
    },
  })
    .png()
    .toBuffer();
  assert.ok(image.length > 100000);
  const { s, send, type, text, store, commands } = await terminal(t, async () => image);
  type("/paste");
  send("\r");
  assert.match(await text(), /Screenshot 1.png/);
  assert.equal(s.draft.message, undefined);
  const file = s.files[0];
  assert.ok(file.token);
  const drafts = store();
  let data = "";
  while (data.length < file.size) data += drafts.part!(file.token, data.length);
  assert.ok(Buffer.from(data, "base64").equals(image));
  type("/remove");
  send("\r");
  await text();
  assert.throws(() => drafts.part!(file.token!, 0));
  drafts.close();
  assert.equal(commands.length, 0);
});

test("missing, denied and cancelled clipboard reads never submit or discard the draft", async (t) => {
  const pending = Promise.withResolvers<Uint8Array>();
  let reads = 0;
  const { s, send, type, text, commands } = await terminal(t, async () => {
    reads++;
    if (reads === 1) return null;
    if (reads === 2) throw Error("denied");
    if (reads === 3) return undefined;
    return pending.promise;
  });
  type("keep this");
  send("\x0f");
  send("\x16");
  send("\x1b");
  assert.equal(reads, 0);
  send("\x16");
  assert.match(await text(), /No image on the clipboard/);
  send("\x16");
  assert.match(await text(), /Cannot paste/);
  send("\x16");
  assert.match(await text(), /clipboard unavailable/);
  send("\x16");
  send("\r");
  send("\x03");
  assert.match(await text(), /Staging cancelled/);
  assert.equal(s.busy, false);
  pending.resolve(Buffer.from("89504e470d0a1a0a", "hex"));
  await delay(0);
  assert.equal(s.draft.message?.text, "keep this");
  assert.equal(s.files.length, 0);
  assert.equal(commands.length, 0);
});
