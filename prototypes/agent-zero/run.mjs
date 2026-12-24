// Run once per freshly staged copy. The automatic approvals below belong
// solely to this offline experiment. They are never part of the service.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { appendFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Transcript } from "../../durable/ag-ui/transcript.ts";
import { connect } from "../../durable/agent/client.ts";
import { instructions, select } from "../../durable/agent/workspace.ts";
import { codex } from "./codex.mjs";

process.umask(0o077);
const [root, engine] = process.argv.slice(2);
const sha = (data) => createHash("sha256").update(data).digest("hex");
const text = (file) => readFileSync(file, "utf8").trim();
const env = {
  HOME: "/nonexistent",
  PATH: "/usr/bin:/bin",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_ALLOW_PROTOCOL: "",
};
const git = (cwd, ...args) =>
  execFileSync("/usr/bin/git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], {
    cwd,
    env,
    encoding: "utf8",
  }).trim();
function privateDir(dir) {
  assert.equal(realpathSync(dir), dir);
  const meta = lstatSync(dir);
  assert.equal(meta.uid, process.getuid());
  assert.equal(meta.mode & 0o077, 0);
  assert(meta.isDirectory());
}
assert(["pi", "codex"].includes(engine));
assert.match(root, /^\/tmp\/weave-lab-[a-zA-Z0-9]{8}$/);
privateDir(root);
const repo = text(join(root, engine === "pi" ? "a" : "b"));
assert.match(repo, /^\/tmp\/repo-[a-zA-Z0-9]{8}$/);
privateDir(repo);
assert.notEqual(text(join(root, "a")), text(join(root, "b")));
const tree = "e700290b961f8ae0f2f66e51aa6374489bceb427";
assert.equal(git(repo, "rev-parse", "HEAD^{tree}"), tree);
assert.equal(git(repo, "rev-list", "--all", "--count"), "1");
assert.equal(git(repo, "remote"), "");
assert.equal(git(repo, "status", "--porcelain"), "");
assert(!lstatSync(join(repo, ".git")).isSymbolicLink());

const dir = join(root, engine);
mkdirSync(dir);
const home = join(homedir(), ".local/state/weave-agent");
const project = select(repo, home);
const model = "gpt-6.3-astra";
const config = { effort: "high", requests: 60, output: 16384 };
const prompt = text(new URL("./task.md", import.meta.url));
const answer =
  "No further information is available. Use the report, repository and tests and apply your judgment.";
const context = sha(await instructions(project, config));
const start = Date.now();
const signal = AbortSignal.timeout(30 * 60_000);
function record(data) {
  const event = { ms: Date.now() - start, ...data };
  appendFileSync(join(dir, "events.jsonl"), JSON.stringify(event) + "\n");
}
record({ kind: "start", engine, tree, model, config, context, prompt: sha(prompt), start });

async function pi() {
  const client = await connect(home);
  let final = "",
    complete = false,
    serial = Promise.resolve();
  const done = Promise.withResolvers();
  const turn = randomUUID(),
    answered = new Set();
  try {
    const status = await client.status();
    assert(status.ready && status.model === model && !status.unhealthy.length);
    // Keep measuring decisions even when the service defaults to YOLO.
    const id = await client.create(repo, { effort: config.effort, benchmark: { requests: config.requests, output: config.output }, review: true });
    const info = (await client.list()).find((t) => t.id === id);
    assert.equal(info.path, repo);
    for (const k in config) assert.equal(info[k], config[k]);
    const view = new Transcript(id);
    async function decide(req) {
      if (complete || req.turnId !== turn || signal.aborted) return;
      const question = req.interrupt.reason === "input_required";
      if (question) record({ kind: "question" });
      else {
        const op = await client.review(req.requestId);
        assert(op && ["weave_shell", "weave_edit", "weave_patch"].includes(op.tool));
        record({ kind: "approval", name: op.tool, args: op.args });
      }
      const value = question ? { kind: "text", text: answer } : { kind: "decision", allow: true };
      assert.equal(
        (await client.command(turn, { kind: "answer", requestId: req.requestId, answer: value })).kind,
        "accepted",
      );
    }
    await client.attach(view, (batch) => {
      for (const { item, turnId } of batch.changes) {
        if (turnId !== turn) continue;
        if (item.kind === "toolProposed")
          record({ kind: "tool", name: item.tool, summary: item.summary, id: item.callId });
        if (item.kind === "toolEnded") record({ kind: "result", state: item.outcome, id: item.callId });
        if (item.kind === "assistant") final = item.text;
        if (item.kind === "turnEnded") {
          complete = true;
          done.resolve(item.outcome.kind);
        }
      }
      const req = view.pending;
      if (req && !answered.has(req.requestId)) {
        answered.add(req.requestId);
        serial = serial.then(() => decide(req)).catch(() => done.resolve("decision failure"));
      }
    });
    assert(!view.state.active && !view.state.queued.length && !view.messages.length);
    record({ kind: "verified", model, effort: config.effort, id });
    signal.addEventListener("abort", () => done.resolve("time limit"), { once: true });
    void client.done.then(() => done.resolve("disconnect"));
    assert.equal((await client.submit(prompt, turn)).kind, "accepted");
    const statusText = await done.promise;
    if (!complete) {
      await client.command(turn, { kind: "cancel" });
      for (let i = 0; !complete && i < 300; i++) await new Promise((r) => setTimeout(r, 100));
      assert(complete, "Resolve the live turn before capturing its working tree");
    }
    await serial;
    const stats = await client.usage();
    return { status: statusText, final, requests: stats.reserved, usage: stats.models["openai/" + model] };
  } finally {
    client.close();
  }
}

const result =
  engine === "pi" ? await pi() : await codex({ project, dir, model, config, prompt, answer, signal, record });
const elapsedMs = Date.now() - start;
record({ kind: "end", elapsedMs, status: result.status, requests: result.requests });
writeFileSync(join(dir, "result.json"), JSON.stringify({ ...result, elapsedMs }, null, 2));
// Use an independent trusted Git directory for capture. Ignore contestant
// hooks, remotes, config and index, and include newly added test files.
const baseline = join(root, "baseline");
const captureEnv = { ...env, GIT_INDEX_FILE: join(dir, "index") };
const capture = (...args) =>
  execFileSync(
    "/usr/bin/git",
    [
      "--git-dir=" + join(baseline, ".git"),
      "--work-tree=" + repo,
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    { cwd: repo, env: captureEnv, maxBuffer: 64 << 20 },
  );
capture("read-tree", "HEAD");
capture("add", "--all", "--", ".");
const patch = capture("diff", "--cached", "--no-ext-diff", "--no-textconv", "--binary", "HEAD");
writeFileSync(join(dir, "solution.patch"), patch, { mode: 0o400, flag: "wx" });
const receipt = {
  engine,
  tree,
  prompt: sha(prompt),
  context,
  elapsedMs,
  status: result.status,
  requests: result.requests,
  bytes: patch.length,
  patch: sha(patch),
};
writeFileSync(join(dir, "sealed.json"), JSON.stringify(receipt, null, 2), { mode: 0o400, flag: "wx" });
console.log(JSON.stringify(receipt));
