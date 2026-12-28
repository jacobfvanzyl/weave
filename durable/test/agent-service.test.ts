import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fingerprint } from "../../compute/canonical.ts";
import type { Change } from "../ag-ui/transcript.ts";
import { Transcript } from "../ag-ui/transcript.ts";
import { connect, type Client } from "../agent/client.ts";
import { serve } from "../agent/service.ts";
import {
  fauxAssistantMessage,
  fauxToolCall,
  fauxProvider,
  type FauxResponseFactory,
} from "@earendil-works/pi-ai/providers/faux";
import { grant } from "../native/fixture.ts";
import sharp from "sharp";
import { Thread } from "../native/thread.ts";
import type { Action, Item } from "../../protocol/thread/v2.ts";

const linux = { skip: process.platform !== "linux" };
const answer = (requestId: string, allow = true): Action => ({
  kind: "answer",
  requestId,
  answer: { kind: "decision", allow },
});
async function until(f: () => unknown) {
  for (let i = 0; i < 600; i++) {
    if (f()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for a Thread state transition");
}
async function setup(t: TestContext, review = true, provide = () => grant()) {
  const dir = mkdtempSync(join(tmpdir(), "weave-service-"));
  const path = join(dir, "state"),
    repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], {
    env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const access = {
    grant: provide,
    status: () => ({ model: "faux-1", configured: true, ready: true, check: null }),
  };
  let stop = await serve(path, access);
  const clients: Client[] = [];
  async function client() {
    const c = await connect(path);
    clients.push(c);
    return c;
  }
  const c = await client();
  const id = await c.create(repo, { effort: "high", review }, false, "new");
  const view = new Transcript(id);
  const seen: Item[] = [];
  await c.attach(view, (b) => seen.push(...b.changes.map((e) => e.item)));
  t.after(async () => {
    for (const c of clients) c.close();
    await stop();
    rmSync(dir, { force: true, recursive: true });
  });
  return {
    client,
    c,
    id,
    view,
    seen,
    repo,
    path,
    access,
    async restart() {
      await stop();
      stop = await serve(path, access);
    },
  };
}

test(
  "private model choices persist on exactly one Thread and stale pickers cannot overwrite them",
  linux,
  async (t) => {
    const { client, c, id, view, repo, path, restart } = await setup(t, true, () => {
      const g = grant({
        models: [
          { id: "faux-1", reasoning: true },
          { id: "faux-2", reasoning: true },
        ],
      });
      g.settings.thinkingLevel = "high";
      g.choices = async () => [
        { model: "faux-1", efforts: ["high"] },
        { model: "faux-2", efforts: ["medium", "high"] },
      ];
      return g;
    });
    const other = await client();
    await assert.rejects(other.modelOptions());
    await other.attach(new Transcript(id));
    const picker = await other.modelOptions();
    const choice = { model: "faux-2", effort: "medium" } as const;
    await assert.rejects(
      c.chooseModel(picker.generation, picker.revision, { ...choice, model: "arbitrary" }),
    );
    assert.deepEqual((await c.chooseModel(picker.generation, picker.revision, choice)).current, choice);
    await assert.rejects(other.chooseModel(picker.generation, picker.revision, picker.current));
    const second = await other.create(repo, { effort: "high", review: true });
    assert.equal((await c.list()).find((t) => t.id === second)?.model, "faux-1");
    c.close();
    other.close();
    await restart();
    const resumed = await client();
    await resumed.attach(view);
    const listing = (await resumed.list()).find((t) => t.id === id)!;
    assert.equal(listing.model, "faux-2");
    assert.equal(listing.effort, "medium");
    assert.ok(!("requests" in listing) && !("output" in listing));
    assert.equal(listing.yolo, false);
    assert.deepEqual((await resumed.modelOptions()).current, choice);
    await resumed.submit("test", "first");
    await until(() => view.outcome("first"));
    assert.equal(view.outcome("first")?.kind, "completed");
    assert.equal((await resumed.usage()).reserved, 1);
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const cli = spawn(process.execPath, [join(import.meta.dirname, "../agent/cli.ts"), "attach", id], {
      env: { PATH: "/usr/bin:/bin", WEAVE_AGENT_HOME: path },
      cwd: repo,
    });
    let out = "";
    cli.stdout.on("data", (chunk) => (out += chunk));
    cli.stdin.end("/model\n/effort high\n/model faux-1\n");
    const [code] = await once(cli, "close");
    assert.equal(code, 0);
    assert.match(out, /Current · faux-2 · medium/);
    assert.match(out, /Current · faux-2 · high/);
    assert.match(out, /Current · faux-1 · high/);
    assert.equal((await resumed.usage()).reserved, 1);
  },
);

test("writable Threads default to automatic edits, patches and shell but still ask questions", linux, async (t) => {
  const { client, c, id, view, seen, repo, restart } = await setup(t, false);
  assert.equal((await c.list())[0].yolo, true);
  assert.equal(await c.create(repo, { effort: "high" }, false, "new"), id);
  await assert.rejects(c.create(repo, { effort: "high", review: true }, false, "new"));
  await c.submit("edit original", "edit");
  await until(() => view.outcome("edit"));
  await c.submit("patch original updated", "patch");
  await until(() => view.outcome("patch"));
  assert.equal(readFileSync(join(repo, "notes"), "utf8"), "updated");
  const proposals = seen.filter((i) => i.kind === "toolProposed");
  assert.equal(proposals.length, 2);
  assert.ok(proposals.every((i) => !i.approvalId));
  c.close();
  await c.done;
  await restart();
  const resumed = await client();
  await resumed.attach(view);
  const text = "run echo once >> notes";
  const receipt = await resumed.submit(text, "shell");
  await until(() => view.outcome("shell"));
  assert.deepEqual(await resumed.submit(text, "shell"), receipt);
  assert.equal(readFileSync(join(repo, "notes"), "utf8"), "updatedonce\n");
  await resumed.submit("ask Which project?", "question");
  await until(() => view.pending);
  assert.equal(view.pending!.interrupt.reason, "input_required");
});

test("private details and command proofs survive losing the viewer and restarting Pi", linux, async (t) => {
  const { c, id, view, repo, restart, path } = await setup(t, false);
  const { owner } = await c.status();
  await assert.rejects(connect(path, crypto.randomUUID()), /Unexpected Weave Agent/);
  const { generation } = view.state.head;
  const command = "printf 'private-output' && printf once >> effect";
  const action: Action = { kind: "submit", prompt: [{ kind: "text", text: "run " + command }] };
  const hash = await fingerprint({ turnId: "run", action });
  assert.equal(await c.receipt(generation, "run", hash), "missing");
  await c.submit("edit previous", "edit");
  await until(() => view.outcome("edit"));
  await c.command("run", action, "run");
  await until(() => view.outcome("run"));
  c.close();
  await restart();
  writeFileSync(join(repo, "notes"), "later changes");
  const next = await connect(path, owner);
  t.after(() => { next.close(); });
  await assert.rejects(next.receipt(generation, "run", hash));
  const changes: Change[] = [];
  await next.attach(new Transcript(id), (b) => changes.push(...b.changes));
  const shell = changes.find(({ item }) => item.kind === "toolProposed" && item.tool === "weave_shell")!;
  const edit = changes.find(({ item }) => item.kind === "toolEnded" && item.edit)!;
  assert.doesNotMatch(JSON.stringify(shell), /private-output/);
  assert.deepEqual(await next.inspect(edit.cursor), { kind: "edit", path: "notes", before: "", after: "previous" });
  const detail = await next.inspect(shell.cursor);
  assert.ok(detail?.kind === "shell");
  assert.equal(detail.command, command);
  assert.match(detail.output!, /Exit 0\nprivate-output/);
  assert.equal(await next.inspect({ ...shell.cursor, generation: crypto.randomUUID() }), null);
  assert.equal(await next.inspect(changes.find((e) => e.item.kind === "input")!.cursor), null);
  assert.equal(await next.receipt(generation, "run", hash), "accepted");
  assert.equal(await next.receipt(generation, "run", "1".repeat(64)), "keyConflict");
  assert.equal(await next.receipt(crypto.randomUUID(), "run", hash), "staleGeneration");
  assert.equal(readFileSync(join(repo, "effect"), "utf8"), "once");
});

test(
  "the private service resumes an approval without any viewer and arbitrates two answers",
  linux,
  async (t) => {
    const { client, c, id, view, seen, repo, path, access, restart } = await setup(t);
    assert.equal(statSync(join(path, "agent.sock")).mode & 0o777, 0o600);
    await assert.rejects(serve(path, access), /locked/);
    assert.equal((await c.status()).threads, 1);
    assert.equal(await c.create(repo, { effort: "high", review: true }, false, "new"), id);
    await assert.rejects(c.create(repo, { effort: "low", review: true }, false, "new"));
    await assert.rejects(c.create(repo, { effort: "high" }, false, "new"));
    const command = "echo effect >> notes";
    await c.submit("run " + command, "first");
    await until(() => view.pending);
    const req = view.pending!;
    const head = view.state.head;
    assert.equal((await c.review(req.requestId))?.args.command, command);
    assert.equal((await c.list())[0].activity, "waiting");
    assert.doesNotMatch(JSON.stringify(seen.filter((i) => i.kind === "toolProposed")), /echo effect/);
    c.close();
    await c.done;
    await restart();
    assert.ok(!existsSync(join(repo, "notes")));
    const a = await client(),
      b = await client(),
      other = new Transcript(id);
    assert.equal((await a.list())[0].yolo, false);
    const resumed: Item[] = [];
    await a.attach(view, (b) => resumed.push(...b.changes.map((e) => e.item)));
    await b.attach(other);
    assert.deepEqual(view.state.head, head);
    assert.equal(resumed.length, 0);
    assert.deepEqual(other.pending, req);
    assert.equal((await b.review(req.requestId))?.args.command, command);
    const first = await b.command("first", answer(req.requestId), "yes");
    assert.equal(first.kind, "accepted");
    const loser = await a.command("first", answer(req.requestId, false), "no");
    assert.equal(loser.kind, "rejected");
    b.close();
    a.close();
    await until(() => existsSync(join(repo, "notes")));
    const d = await client();
    await d.attach(view, (b) => resumed.push(...b.changes.map((e) => e.item)));
    await until(() => view.outcome("first"));
    assert.equal(view.outcome("first")?.kind, "completed");
    assert.equal(resumed.filter((i) => i.kind === "toolStarted").length, 1);
    assert.equal(resumed.filter((i) => i.kind === "toolEnded").length, 1);
    assert.equal((await d.usage()).reserved, 2);
    await restart();
    const e = await client();
    await e.attach(view);
    assert.deepEqual(await e.command("first", answer(req.requestId), "yes"), first);
    assert.equal((await e.command("first", answer(req.requestId, false), "yes")).kind, "rejected");
    assert.equal(readFileSync(join(repo, "notes"), "utf8"), "effect\n");
    assert.equal((await e.usage()).reserved, 2);
  },
);

test("denial, queued work, steering and cancellation use the original turn", linux, async (t) => {
  const { c, view, seen, repo } = await setup(t);
  await c.submit("edit forbidden", "first");
  await until(() => view.pending);
  const id = view.pending!.requestId;
  assert.equal((await c.command("first", { kind: "cancel" }, "late", true)).kind, "rejected");
  await c.submit("withdraw me", "early");
  assert.equal((await c.command("early", { kind: "cancel" }, "withdraw", true)).kind, "accepted");
  assert.equal(view.state.queued.length, 0);
  await c.submit("followup", "next");
  assert.equal(
    (await c.command("first", { kind: "steer", prompt: [{ kind: "text", text: "avoid writing" }] })).kind,
    "accepted",
  );
  assert.equal((await c.command("first", answer(id, false))).kind, "accepted");
  await until(() => view.outcome("next"));
  assert.ok(!existsSync(join(repo, "notes")));
  assert.ok(seen.some((i) => i.kind === "steer"));
  await c.submit("edit cancel", "third");
  await until(() => view.pending);
  assert.equal((await c.command("third", answer(id))).kind, "rejected");
  assert.equal((await c.command("third", { kind: "cancel" })).kind, "accepted");
  await until(() => view.outcome("third"));
  assert.equal(view.outcome("third")?.kind, "cancelled");
  assert.ok(!existsSync(join(repo, "notes")));
});

test("stale shell inputs cannot run, interrupted commands stay uncertain", linux, async (t) => {
  const { c, view, seen, repo } = await setup(t);
  await c.submit("run touch should-not-exist", "stale");
  await until(() => view.pending);
  writeFileSync(join(repo, "changed"), "external change");
  await c.command("stale", answer(view.pending!.requestId));
  await until(() => view.outcome("stale"));
  assert.ok(!existsSync(join(repo, "should-not-exist")));
  assert.ok(seen.some((i) => i.kind === "toolEnded" && i.outcome === "failed"));
  await c.submit("run echo once >> started && sleep 20 && touch too-late", "active");
  await until(() => view.pending);
  await c.command("active", answer(view.pending!.requestId));
  await until(() => existsSync(join(repo, "started")));
  await c.command("active", { kind: "cancel" });
  await until(() => view.outcome("active"));
  assert.ok(view.uncertain("active"));
  assert.equal(readFileSync(join(repo, "started"), "utf8"), "once\n");
  assert.ok(!existsSync(join(repo, "too-late")));
});

test(
  "the CLI can detach and review the same Thread without interpreting output as terminal control",
  linux,
  async (t) => {
    const { spawn } = await import("node:child_process");
    const { once } = await import("node:events");
    const { path, repo, c } = await setup(t);
    const run = async (...args: string[]) => {
      const cli = spawn(process.execPath, [join(import.meta.dirname, "../agent/cli.ts"), ...args], {
        env: { PATH: "/usr/bin:/bin", WEAVE_AGENT_HOME: path },
        cwd: repo,
        stdio: "pipe",
      });
      let out = "",
        err = "";
      cli.stdout.on("data", (chunk) => (out += chunk));
      cli.stderr.on("data", (chunk) => (err += chunk));
      cli.stdin.end();
      const [code] = await once(cli, "close");
      return { code, out: out.trim(), err };
    };
    const invalid = await run("new", "--effort", "persistent");
    assert.equal(invalid.code, 2);
    assert.match(invalid.err, /Unsupported reasoning effort/);
    assert.equal((await run("new", "--review", "--read-only")).code, 2);
    assert.equal((await run("new", "--tui")).code, 2);
    assert.equal((await run("new", "--tui", "--detach")).code, 2);
    assert.match((await run("--help")).out, /--tui/);
    const prompt = "edit " + String.fromCharCode(27) + "[2Jtext";
    const result = await run("new", "--review", "--prompt", prompt, "--detach");
    assert.equal(result.code, 0, result.err);
    assert.match(result.out, /^wt-d_[a-zA-Z0-9_-]{20}$/);
    const client = await connect(path);
    const view = new Transcript(result.out);
    await client.attach(view);
    await until(() => view.pending);
    assert.equal((await c.list()).length, 2);
    // Even an immediate EOF must print the pending owner review. Force the
    // reply to arrive after the initial transcript and attach receipt.
    const review = Thread.prototype.reviewOperation;
    t.mock.method(Thread.prototype, "reviewOperation", async function (this: Thread, id: string) {
      await delay(150);
      return review.call(this, id);
    });
    const consoleView = await run("attach", result.out);
    assert.equal(consoleView.code, 0, consoleView.err);
    assert.ok(!consoleView.out.includes(String.fromCharCode(27)));
    assert.match(consoleView.out, /Owner review/);
    assert.ok(consoleView.out.includes("/approve " + view.pending!.requestId));
    assert.ok(!existsSync(join(repo, "notes")));
    client.close();
    assert.equal((await run("attach", result.out, "--review")).code, 2);
    const ro = await run("new", "--read-only", "--detach");
    const auto = await run("new", "--detach");
    const rows = await c.list();
    assert.equal(rows.find((r) => r.id === ro.out)?.readOnly, true);
    assert.equal(rows.find((r) => r.id === ro.out)?.yolo, false);
    assert.equal(rows.find((r) => r.id === auto.out)?.yolo, true);
    assert.match((await run("attach", auto.out)).out, /YOLO/);
  },
);

// Exercise actual process loss, including a stale Unix socket. No signal or
// finally block can write the missing receipt on behalf of the killed owner.
test("a crash after the effect but before its receipt never repeats the command", linux, async (t) => {
  const { spawn } = await import("node:child_process");
  const { once } = await import("node:events");
  const dir = mkdtempSync(join(tmpdir(), "weave-crash-"));
  const path = join(dir, "state"),
    repo = join(dir, "repo");
  execFileSync("git", ["init", "-q", "-b", "main", repo], {
    env: { PATH: "/usr/bin:/bin", HOME: dir, GIT_CONFIG_NOSYSTEM: "1" },
  });
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import {serve} from "./agent/service.ts";
    import {grant} from "./native/fixture.ts";
    await serve(process.argv[1], {grant:()=>grant(),status:()=>({ready:true})});
    console.log("ready");
  `,
      path,
    ],
    {
      cwd: join(import.meta.dirname, ".."),
      env: { PATH: "/usr/bin:/bin", HOME: dir, TMPDIR: dir },
      stdio: "pipe",
    },
  );
  const exit = once(child, "close");
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await exit;
    await stop?.();
    rmSync(dir, { recursive: true, force: true });
  });
  await Promise.race([
    once(child.stdout, "data"),
    exit.then(() => {
      throw Error("Could not start fixture");
    }),
  ]);
  const client = await connect(path);
  const id = await client.create(repo);
  const view = new Transcript(id);
  await client.attach(view);
  const text = "run echo effect >> marker && sleep 1";
  const receipt = await client.submit(text, "once");
  await until(() => existsSync(join(repo, "marker")));
  child.kill("SIGKILL");
  await exit;
  await client.done;
  stop = await serve(path, {
    grant: () => grant(),
    status: () => ({ model: "faux-1", ready: true, configured: true, check: null }),
  });
  const other = await connect(path);
  const items: Item[] = [];
  const replay = new Transcript(id);
  await other.attach(replay, (b) => items.push(...b.changes.map((e) => e.item)));
  await until(() => replay.outcome("once"));
  assert.equal(replay.outcome("once")?.kind, "failed");
  assert.ok(replay.uncertain("once"));
  assert.deepEqual(await other.submit(text, "once"), receipt);
  assert.equal(items.filter((i) => i.kind === "toolStarted").length, 1);
  assert.equal(readFileSync(join(repo, "marker"), "utf8"), "effect\n");
  other.close();
});

test("clients tolerate initial cold start but never resend work after disconnect", linux, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "weave-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "state");
  const waiting = connect(path);
  await delay(50);
  const stop = await serve(path, {
    grant: () => grant(),
    status: () => ({ model: "faux-1", configured: true, ready: true, check: null }),
  });
  const c = await waiting;
  try {
    assert.equal((await c.list()).length, 0);
  } finally {
    await stop();
  }
  await c.done;
  await assert.rejects(c.list(), /closed/);
});

test("private uploads and large submissions use ordinary durable admission", linux, async (t) => {
  const { c, view, seen } = await setup(t, false);
  const id = crypto.randomUUID();
  const data = Buffer.from("document".repeat(20000)).toString("base64");
  await c.upload(id, { name: "file.txt", mediaType: "text/plain", data });
  const text = "work".repeat(40000);
  const prompt = [
    { kind: "text" as const, text },
    { kind: "attachment" as const, id, mediaType: "text/plain" },
  ];
  const result = await c.command("large", { kind: "submit", prompt }, "once");
  assert.equal(result.kind, "accepted");
  await until(() => view.outcome("large"));
  const entry = seen.find((item) => item.kind === "input")!;
  assert.equal(entry.text, text);
  assert.equal(entry.attachments?.[0].bytes, 160000);
  assert.equal((await c.command("again", { kind: "submit", prompt })).kind, "rejected");
});

test("large edit and shell pages survive restart outside the public transcript", linux, async (t) => {
  const { c, view, id, client, restart, repo } = await setup(t, false);
  const original = "original".repeat(22000);
  const content = "replacement".repeat(15000);
  writeFileSync(join(repo, "notes"), original);
  await c.submit("edit " + content, "edit");
  await until(() => view.outcome("edit"));
  assert.equal(readFileSync(join(repo, "notes"), "utf8") === content, true);
  await c.submit("run printf '%080000d' 1; printf 'tail'", "run");
  await until(() => view.outcome("run"));
  c.close();
  await restart();
  const next = await client();
  const changes: Change[] = [];
  await next.attach(new Transcript(id), (batch) => changes.push(...batch.changes));
  const shell = changes.find(({ item }) => item.kind === "toolProposed" && item.tool === "weave_shell")!;
  const edit = changes.find(({ item }) => item.kind === "toolEnded" && item.edit)!;
  const last = await next.inspect(shell.cursor, 2);
  assert.ok(last?.kind === "shell" && last.pages === 3 && last.output?.endsWith("1tail"));
  let before = "",
    after = "";
  for (let i = 0; ; i++) {
    const detail = await next.inspect(edit.cursor, i);
    assert.ok(detail?.kind === "edit");
    before += detail.before;
    after += detail.after;
    if (i + 1 === detail.pages) break;
  }
  assert.ok(before === original && after === content);
  assert.equal(await next.inspect(edit.cursor, 42), null);
});

test("originals survive restart, a model can read by ID only in the admitting Thread", linux, async (t) => {
  const first = crypto.randomUUID(),
    second = crypto.randomUUID();
  const original = Buffer.from("prefix".repeat(220000) + "late marker");
  const data = original.toString("base64");
  let attempts = 0;
  const replies: string[] = [];
  const { c, view, id, client, restart, repo } = await setup(t, false, () => {
    const f = fauxProvider();
    f.setResponses(
      Array.from(
        { length: 12 },
        (): FauxResponseFactory =>
          ({ messages }) => {
            const last = messages.findLast((m) => m.role !== "system")!;
            if (last.role === "user" && typeof last.content === "string") {
              attempts++;
              return fauxAssistantMessage(
                fauxToolCall("weave_read", {
                  path: ".",
                  attachmentId: first,
                  format: "search",
                  query: "late marker",
                }),
                { stopReason: "toolUse" },
              );
            }
            replies.push(JSON.stringify(last.content));
            return fauxAssistantMessage("done");
          },
      ),
    );
    return { ...grant(), provider: f.provider };
  });
  const progress: number[] = [];
  await c.upload(
    first,
    { name: "input.log", mediaType: "text/plain", data },
    { progress: (n) => progress.push(n) },
  );
  assert.ok(progress.length > 8);
  assert.equal(progress.at(-1), data.length);
  await c.upload(second, { name: "second", mediaType: "application/octet-stream", data: "AA==" });
  const prompt = [
    { kind: "text" as const, text: "attached" },
    { kind: "attachment" as const, id: first, mediaType: "text/plain" },
    { kind: "attachment" as const, id: second, mediaType: "application/octet-stream" },
  ];
  assert.equal((await c.command("files", { kind: "submit", prompt })).kind, "accepted");
  await until(() => view.outcome("files"));
  assert.doesNotMatch(replies[0], /late marker/);
  assert.match(replies[0], /input.log/);
  c.close();
  await restart();
  const next = await client();
  const changes: Change[] = [];
  const reopened = new Transcript(id);
  await next.attach(reopened, (b) => changes.push(...b.changes));
  const entry = changes.find((e) => e.item.kind === "input")!;
  assert.doesNotMatch(JSON.stringify(entry), /digest|prefix/);
  let collected = "";
  while (collected.length < data.length) {
    const part = await next.original(entry.cursor, first, collected.length);
    assert.ok(part);
    collected += part;
  }
  assert.ok(data === collected);
  assert.equal(await next.original(entry.cursor, second, 0), "AA==");
  await assert.rejects(next.original(entry.cursor, crypto.randomUUID(), 0));
  await assert.rejects(next.original({ ...entry.cursor, generation: crypto.randomUUID() }, first, 0));
  await next.submit("find", "read");
  await until(() => reopened.outcome("read"));
  assert.match(replies.at(-1)!, /byte 1320000/);
  const other = await client();
  const distinct = new Transcript(
    await other.create(repo, { effort: "high", review: false }, false, "other"),
  );
  await other.attach(distinct);
  await other.submit("find", "read-other");
  await until(() => distinct.outcome("read-other"));
  assert.match(replies.at(-1)!, /Attachment unavailable/);
  assert.equal(attempts, 2);
});

test(
  "the selected model receives only supported previews and the journal keeps the image",
  linux,
  async (t) => {
    const inputs: string[] = [];
    const { c, view } = await setup(t, false, () => {
      const g = grant(
        {
          models: [
            { id: "faux-1", input: ["text"], reasoning: true },
            { id: "vision", input: ["text", "image"], reasoning: true },
          ],
        },
        ({ messages }) => {
          inputs.push(JSON.stringify(messages));
        },
      );
      g.settings.thinkingLevel = "high";
      g.choices = async () => [
        { model: "faux-1", efforts: ["high"] },
        { model: "vision", efforts: ["high"] },
      ];
      return g;
    });
    const id = crypto.randomUUID();
    const data = (
      await sharp({ create: { width: 40, height: 20, channels: 3, background: "blue" } })
        .png()
        .toBuffer()
    ).toString("base64");
    await c.upload(id, { name: "screen.png", mediaType: "image/png", data });
    assert.equal(
      (
        await c.command("screen", {
          kind: "submit",
          prompt: [
            { kind: "text", text: "look" },
            { kind: "attachment", id, mediaType: "image/png" },
          ],
        })
      ).kind,
      "accepted",
    );
    await until(() => view.outcome("screen"));
    assert.match(inputs[0], /text-only model/);
    assert.doesNotMatch(inputs[0], /iVBOR/);
    const picker = await c.modelOptions();
    await c.chooseModel(picker.generation, picker.revision, { model: "vision", effort: "high" });
    await c.submit("look again", "vision");
    await until(() => view.outcome("vision"));
    assert.match(inputs.at(-1)!, /iVBOR/);
  },
);
