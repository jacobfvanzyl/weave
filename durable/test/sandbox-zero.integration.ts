// Explicit opt-in. Only generated commands and a disposable git archive.
// Cloudflare supports just the continuity cases. Run provider-specific tests separately.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { LocalMachine } from "../../compute/adapters/local.ts";
import type { DirectoryAdapter } from "../../compute/node/embedding.ts";
import { Sandbox, type Template } from "../../compute/engine/sandbox.ts";
import { dockerSandbox } from "../../compute/engine/docker/sandbox.ts";
import { running, type ExecutionReport } from "../../compute/service.ts";

import { cfPilot, managed, type Transport } from "./cloudflare-pilot.ts";
import { workloads } from "../../cloud/sandbox/workload.ts";
import { select, workspace } from "../agent/workspace.ts";
import { open } from "./native-client.ts";
import { grant } from "../native/fixture.ts";

const { DIRECT_MODULE, PANDOFS_ATTACH, COMPUTE_BINARY, WEAVE_PROJECTS_BINARY, SANDBOX_IMAGE } = process.env;
const { Direct } = await import(DIRECT_MODULE!);
const now = () => performance.now();
const ms = (t: number) => Math.round(now() - t);
const yes = async () => true;
const thread = () => "wt-" + randomBytes(16).toString("base64url");
async function until(box: Sandbox, id: string, done = (r: ExecutionReport) => !running.has(r.info.state)) {
  const end = now() + 180000;
  for (;;) {
    const r = (await box.request({ kind: "output", id })) as ExecutionReport;
    if (done(r)) return r;
    if (now() > end || (!running.has(r.info.state) && r.info.state !== "conflict"))
      assert.fail(JSON.stringify(r));
    await delay(20);
  }
}

function pilot(t: TestContext, weave = false, cf?: Transport) {
  const base = realpathSync(mkdtempSync("/tmp/weave-wve381-"));
  const root = join(base, "repo");
  const home = join(base, "control");
  mkdirSync(root);
  mkdirSync(home, { mode: 0o700 });
  const env = {
    HOME: base,
    PATH: "/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    WEAVE_PROJECTS_HOME: join(base, "projects"),
  };
  if (weave) {
    const input = execFileSync("git", ["archive", "HEAD"], { maxBuffer: 128 << 20 });
    execFileSync("tar", ["xf", "-"], { cwd: root, input });
  } else {
    mkdirSync(join(root, "compute"));
    writeFileSync(join(root, "compute/canonical.ts"), "export const n: number = 1;");
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root, env });
  writeFileSync(join(root, ".env"), "local-only");
  writeFileSync(join(root, ".git/info/exclude"), "private.fixture\n");
  writeFileSync(join(root, "private.fixture"), "local");
  const projects = (action: string) =>
    JSON.parse(
      execFileSync(WEAVE_PROJECTS_BINARY!, [action, "--json"], { cwd: root, env, encoding: "utf8" }),
    );
  const project = projects("init");
  const tree = project.selectedTree;
  const catalogue = project.catalogue;
  assert.equal(project.replicas[tree].directory.path, root);
  const p = select(root, home);
  const files = new DatabaseSync(join(home, "files.db"));
  const live = new Set<Sandbox>();
  const dbs: DatabaseSync[] = [];
  t.after(async () => {
    let retained = false;
    for (const b of live) {
      await b.sweep(Number.MAX_SAFE_INTEGER);
      if (b.state.instance) retained = true;
      await b.close();
    }
    for (const db of dbs) db.close();
    files.close();
    if (retained) t.diagnostic("Retained for recovery: " + base);
    else rmSync(base, { recursive: true, force: true });
  });
  const read = (file: string) => readFileSync(join(root, file), "utf8");
  const write = (file: string, text: string) => writeFileSync(join(root, file), text);
  const times: { prepare: number[]; dispatch: number[]; ready: number[] } = {
    prepare: [],
    dispatch: [],
    ready: [],
  };
  // Report successful provider round trips only, without terminal data or IDs.
  const controls: Record<"poll" | "write" | "resize" | "stop", number[]> = {
    poll: [],
    write: [],
    resize: [],
    stop: [],
  };
  async function measure<T>(kind: keyof typeof controls, run: () => Promise<T>) {
    const begin = now();
    const result = await run();
    controls[kind].push(ms(begin));
    return result;
  }
  let loseReply = false,
    loseReturn = false,
    disconnect = false,
    interrupted = 0,
    permitted = true;
  const managedTimes: unknown[] = [];
  const losses = new Map<string, () => Promise<void>>();
  function session(id: string, idleMs = 60000) {
    const db = new DatabaseSync(join(home, id + ".db"));
    const receipts = new DatabaseSync(join(home, id + "-receipts.db"));
    dbs.push(db, receipts);
    const directory: DirectoryAdapter = new Direct({
      home,
      db: files,
      binary: PANDOFS_ATTACH,
      local: cf ? ["cf-pilot"] : SANDBOX_IMAGE ? [] : ["control"],
    });
    if (!SANDBOX_IMAGE)
      assert.equal(process.platform, "darwin", "Use the Docker provider or the Mac control");
    const template: Template = cf
      ? cfPilot(directory, cf, process.env.PILOT_URL!, "a", managedTimes)
      : SANDBOX_IMAGE
        ? dockerSandbox("bazzite", SANDBOX_IMAGE)
        : {
            id: "control",
            route: "trusted-fixture",
            image: "local-node",
            capabilities: { os: process.platform, arch: process.arch, tools: ["node"] },
            online: () => true,
            open(instance, store) {
              store.exec("CREATE TABLE IF NOT EXISTS control_paths(instance TEXT, pair TEXT PRIMARY KEY)");
              const path = join(home, instance);
              // The verifier and supervisor run outside the command profile.
              // Only fixed pilot programs run here, never arbitrary user input.
              let work = "";
              const m = new LocalMachine({
                id: "control",
                root: path,
                binary: COMPUTE_BINARY!,
                directory: () => work,
              });
              const launch = m.start.bind(m);
              m.start = async (l) => {
                work = directory.directory!("control", l.directory!);
                assert.equal(work, join(home, "copies", l.directory!, "work"));
                store.prepare("INSERT OR IGNORE INTO control_paths VALUES(?,?)").run(instance, l.directory!);
                const profile = `(version 1)(deny default)(import "system.sb")
            (allow file-map-executable process-exec process-fork sysctl-read file-read-metadata)
            (allow file-read* (subpath "/usr") (subpath "/bin") (subpath "/System")
               (subpath "/opt/homebrew") (subpath "/dev") (subpath "/private/etc"))
            (allow file-ioctl (subpath "/dev"))
            (allow file-write* (literal "/dev/null") (literal "/dev/tty"))
            (allow file-read* file-write* (subpath (param "ROOT")) (subpath (param "HOME")))`;
                const argv = [
                  "/usr/bin/sandbox-exec",
                  "-D",
                  "ROOT=" + work,
                  "-D",
                  "HOME=" + join(path, "home"),
                  "-p",
                  profile,
                  ...("argv" in l ? l.argv : ["/bin/bash", "--noprofile", "--norc", "-c", l.script]),
                ];
                return launch({ id: l.id, directory: l.directory, size: l.size, deadline: l.deadline, argv });
              };
              return Object.assign(m, {
                exists: async () => existsSync(path),
                destroy: async () => {
                  for (const row of store
                    .prepare("SELECT pair FROM control_paths WHERE instance=?")
                    .all(instance)) {
                    const pair = String(row.pair);
                    assert.match(pair, /^[0-9a-f]{64}$/);
                    rmSync(join(home, "copies", pair), { recursive: true, force: true });
                  }
                  rmSync(path, { recursive: true, force: true });
                },
              });
            },
          };
    let admitted = 0;
    const capture = directory.capture.bind(directory);
    directory.capture = async (...args) => {
      const result = await capture(...args);
      if (loseReturn) {
        loseReturn = false;
        throw Error("Lost file acknowledgement");
      }
      return result;
    };
    const claim = directory.claim.bind(directory);
    directory.claim = (...args) => {
      admitted = now();
      return claim(...args);
    };
    const create = template.open;
    template.open = (instance, db) => {
      const opened = now();
      const m = create(instance, db);
      let initial = true;
      losses.set(id, () => m.destroy());
      const acquire = m.acquire.bind(m),
        start = m.start.bind(m),
        read = m.read.bind(m);
      m.acquire = async () => {
        const t0 = initial ? opened : now();
        initial = false;
        await acquire();
        times.prepare.push(ms(t0));
      };
      m.start = async (l) => {
        const begin = now();
        times.ready.push(ms(admitted));
        const r = await start(l);
        times.dispatch.push(ms(begin));
        if (loseReply) {
          loseReply = false;
          throw Error("Lost launch reply");
        }
        return r;
      };
      m.read = async (r) => {
        if (disconnect) {
          interrupted++;
          throw Error("Disconnected");
        }
        return measure("poll", () => read(r));
      };
      const write = m.write.bind(m);
      const resize = m.resize.bind(m);
      const stop = m.stop.bind(m);
      m.write = (r, data) => measure("write", () => write(r, data));
      m.resize = (r, size) => measure("resize", () => resize(r, size));
      m.stop = (r) => measure("stop", () => stop(r));
      return m;
    };
    const box = new Sandbox({
      db,
      receipts,
      directory,
      root,
      thread: id,
      tree,
      project: catalogue.id,
      defaults: { id: "base", version: "default-node" },
      overrides: new Map([
        [
          catalogue.id,
          { id: cf ? "cf-node" : SANDBOX_IMAGE ? "rust-node" : "mac-node", version: template.image },
        ],
      ]),
      providers: [template],
      policy: {
        computers: [template.id],
        idleMs,
        authorize: () => permitted,
        profile: {
          id: "build",
          trust: "private",
          requires: { tools: SANDBOX_IMAGE ? ["node", "cargo"] : ["node"] },
        },
      },
    });
    live.add(box);
    return box;
  }
  return {
    session,
    live,
    p,
    read,
    write,
    times,
    controls,
    managedTimes,
    root,
    projects,
    catalogue,
    tree,
    losses,
    disconnect: (v: boolean) => (disconnect = v),
    lose: () => {
      loseReply = loseReturn = true;
    },
    acknowledged: () => !loseReply && !loseReturn,
    interrupted: () => interrupted,
    permit: (v: boolean) => (permitted = v),
  };
}

for (const weave of [false, true]) {
  test("Agent continuity on " + (weave ? "Weave archive" : "fixture"), async (t) => {
    const url = process.env.PILOT_URL;
    if (url && SANDBOX_IMAGE) throw Error("Choose a single provider");
    const cf =
      url === "simulation"
        ? ((await (await import("./cloudflare-simulation.mjs")).simulate(t)) as Transport)
        : url
          ? managed(url, process.env.PILOT_KEY ?? "")
          : undefined;
    const f = pilot(t, weave, cf);
    const threadId = thread();
    const b = f.session(threadId);
    const c = await open(t, (sql) => workspace(f.p, sql, undefined, b), grant(), undefined, {
      threadId,
      timeoutMs: cf || SANDBOX_IMAGE || weave ? 180000 : 5000,
    });
    let count = 0;
    async function turn(text: string, approve = true) {
      const n = ++count;
      const id = "turn-" + n;
      const begin = now();
      await c.submit(id, text);
      const proposal = await c.wait("toolProposed", n);
      if (text.startsWith("read ")) assert.ok(!proposal.approvalId);
      else {
        assert.ok(proposal.approvalId);
        assert.equal(
          (
            await c.command("answer-" + n, id, {
              kind: "answer",
              requestId: proposal.approvalId,
              answer: { kind: "decision", allow: approve },
            })
          ).kind,
          "accepted",
        );
      }
      await c.wait("turnEnded", n);
      const end = c.events().findLast((e) => e.kind === "toolEnded" && e.callId === proposal.callId);
      if (approve)
        assert.equal(
          end?.kind === "toolEnded" && end.outcome,
          "succeeded",
          JSON.stringify(c.events().slice(-6)),
        );
      return ms(begin);
    }
    await turn("edit first");
    await turn("read notes");
    await turn("run touch refused", false);
    assert.equal(b.state.generation, 0);
    const rust = SANDBOX_IMAGE
      ? ` && cargo -V && printf 'fn main() {}' | rustc - -o dist/smoke && dist/smoke`
      : "";
    const cold = await turn("run " + workloads.cold + rust);
    assert.equal(f.read("result"), "ok\n");
    const first = b.state.instance;
    assert.ok(first);
    assert.ok(!existsSync(join(f.root, "dist/canonical.mjs")));
    const readMs = await turn("read result");
    await turn("edit second");
    const editAt = Date.now();
    const warm = await turn("run " + workloads.warm + rust);
    const visibility = Number(f.read("seen")) - editAt;
    assert.ok(Number.isFinite(visibility));
    assert.equal(b.state.instance, first);
    const builds = c
      .events()
      .flatMap((e) => (e.kind === "assistant" ? (e.text.match(/build [0-9]+ [0-9]+/g) ?? []) : []));
    assert.equal(builds.length, 2);
    assert.ok(c.events().some((e) => e.kind === "assistant" && e.text.endsWith("ok\n")));
    const history = await b.request({ kind: "commands" });
    assert.equal(history.kind, "commands");
    assert.equal(history.commands.length, 2);
    const files = history.commands.map(
      (c) => (c as typeof c & { files: NonNullable<ExecutionReport["files"]> }).files,
    );
    assert.ok(files.every((d) => d.input && d.root && d.state === "applied"));
    assert.ok(files[0].transferred! < files[1].transferred!);
    const releaseStart = now();
    assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), true);
    const release = ms(releaseStart);
    assert.equal(b.state.instance, null);
    const recovered = await turn("run " + workloads.recover);
    assert.notEqual(b.state.instance, first);
    assert.equal(b.state.generation, 2);
    assert.equal(f.read("next"), "continued\n");
    assert.ok(c.events().some((e) => e.kind === "assistant" && e.text.includes("generation 2")));
    assert.deepEqual(f.projects("inspect").project.catalogue, f.catalogue);
    assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), true);
    t.diagnostic(
      JSON.stringify({
        builds,
        cold,
        warm,
        visibility,
        readMs,
        release,
        recovered,
        ...f.times,
        ...(cf && { managed: f.managedTimes }),
        history: files,
      }),
    );
  });
}

test("same PTY, second Thread, lost launch reply, disconnect, cancellation and conflict", async (t) => {
  const f = pilot(t);
  const threadId = thread();
  let b = f.session(threadId);
  const other = f.session(thread());
  const exec = async (key: string, script: string, pty = false) =>
    (await b.exec(key, { script, pty }, yes)).info.id;
  f.permit(false);
  await assert.rejects(exec("revoked", "touch forbidden"));
  f.permit(true);
  assert.equal(b.state.instance, null);
  let checks = 0;
  const stale = await b.exec("stale", { script: "touch stale" }, async () => ++checks === 1);
  assert.equal((await until(b, stale.info.id)).info.state, "failed");
  assert.ok(!existsSync(join(f.root, "stale")));
  f.lose();
  const command =
    'test ! -r ../journal && test ! -r /var/lib/weave-runs && test ! -r "$HOME/../runs" || exit 9; echo once >> effect; echo private > "$HOME/sentinel"; exit 7';
  const id = await exec("one", command);
  const r = await until(b, id);
  assert.equal(r.info.exitCode, 7, JSON.stringify(r));
  assert.ok(f.acknowledged());
  assert.equal(r.files?.state, "applied");
  assert.equal(await exec("one", command), id);
  assert.equal(f.read("effect"), "once\n");
  const instance = b.state.instance;
  const two = await other.exec("one", { script: 'test ! -e "$HOME/sentinel" && grep once effect' }, yes);
  assert.equal((await until(other, two.info.id)).info.state, "succeeded");
  assert.notEqual(other.state.instance, instance);
  await assert.rejects(other.request({ kind: "output", id }));
  assert.equal(await other.sweep(Number.MAX_SAFE_INTEGER), true);
  const tty = await exec(
    "pty",
    'test -t 0 && test -e "$HOME/sentinel" && read x && echo "$x" > terminal && stty size',
    true,
  );
  await until(b, tty, (r) => r.info.state === "running");
  assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), false);
  f.disconnect(true);
  const limit = now() + 15000;
  while (!f.interrupted() && now() < limit) await delay(30);
  assert.ok(f.interrupted());
  const previous = b;
  await b.close();
  f.live.delete(b);
  b = f.session(threadId);
  assert.equal(b.state.instance, instance);
  assert.equal(await previous.sweep(Number.MAX_SAFE_INTEGER), false);
  assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), false);
  f.disconnect(false);
  // The first resize may reopen the link. Separate it from warm resizes.
  for (let columns = 75; columns <= 81; columns++) {
    await b.request({ kind: "resize", key: "size-" + columns, id: tty, columns, rows: 33, epoch: 0 });
  }
  await b.request({ kind: "input", key: "key", id: tty, text: "Hello\n", epoch: 0 });
  const out = await until(b, tty);
  assert.match(Buffer.concat(out.output.map((o) => Buffer.from(o.data, "base64"))).toString(), /33 81/);
  assert.equal(f.read("terminal"), "Hello\n");
  const cancel = await exec("cancel", "echo partial > partial; echo ready; sleep 60");
  await until(b, cancel, (r) => r.output.length > 0);
  await b.request({ kind: "stop", id: cancel, key: "stop" });
  assert.equal((await until(b, cancel)).info.state, "cancelled");
  assert.equal(f.read("partial"), "partial\n");
  f.write("collision", "base");
  const conflict = await exec("conflict", "echo remote > collision; read x", true);
  await until(b, conflict, (r) => r.info.state === "running");
  f.write("collision", "local");
  await b.request({ kind: "input", id: conflict, text: "done\n", key: "done", epoch: 0 });
  const blocked = await until(b, conflict);
  assert.equal(blocked.files?.state, "conflict", JSON.stringify(blocked));
  assert.equal(f.read("collision"), "local");
  assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), false);
  await assert.rejects(exec("blocked", "touch forbidden"));
  const variant = blocked.files.variants![0];
  await b.close();
  f.live.delete(b);
  b = f.session(threadId);
  await assert.rejects(b.resume(conflict, { stale: "remote" }));
  await b.resume(conflict, { [variant.id]: "remote" });
  const final = await until(b, conflict, (r) => r.info.state === "succeeded");
  assert.equal(final.files?.state, "applied");
  assert.equal(f.read("collision"), "remote\n");
  t.diagnostic(JSON.stringify(f.controls));
  assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), true);
  assert.equal(f.read("effect"), "once\n");
});

test("loss after publication rematerializes only acknowledged bytes", async (t) => {
  const f = pilot(t);
  const id = thread();
  const b = f.session(id);
  const first = await b.exec("first", { script: 'echo saved > keep; touch "$HOME/old"' }, yes);
  const prior = await until(b, first.info.id);
  assert.equal(prior.files?.state, "applied");
  assert.equal(b.state.pending, null);
  await f.losses.get(id)!();
  const second = await b.exec("second", { script: 'grep saved keep && test ! -e "$HOME/old"' }, yes);
  assert.equal((await until(b, second.info.id)).info.state, "succeeded");
  assert.equal(b.generation(first.info.id), 1);
  assert.equal(b.generation(second.info.id), 2);
  assert.equal(((await b.lookup("first")) as ExecutionReport).info.id, first.info.id);
  assert.equal(await b.sweep(Number.MAX_SAFE_INTEGER), true);
});

test("read-only and YOLO grants never authorize another scope", async (t) => {
  const f = pilot(t);
  const b = f.session(thread());
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const ro = await workspace({ ...f.p, readOnly: true }, (q, ...a) => db.prepare(q).all(...a), undefined, b);
  assert.equal(ro.compute, undefined);
  assert.equal(ro.files.resolve({ ...ro.defaults, home: null, name: "weave_edit", args: {} }), null);
  const auto = await workspace({ ...f.p, yolo: true }, (q, ...a) => db.prepare(q).all(...a), undefined, b);
  const op = {
    key: "k",
    task: 1 as import("../native/types.ts").Operation["task"],
    callId: "1",
    service: "compute",
    name: "weave_shell",
    args: { command: "true" },
    target: {
      ...auto.compute!.resolve({
        ...auto.defaults,
        home: null,
        name: "weave_shell",
        args: { command: "true" },
      }),
      revisionId: "x",
    },
  } as import("../native/types.ts").Operation;
  assert.equal(auto.preapproved!(op), true);
  assert.equal(auto.preapproved!({ ...op, target: { ...op.target, computer: "other" } }), false);
  assert.equal(
    auto.compute!.resolve({
      ...auto.defaults,
      compute: "local",
      home: null,
      name: "weave_shell",
      args: { command: "true" },
    }),
    null,
  );
  assert.equal(b.state.instance, null);
});

test("the idle timer releases a settled Sandbox and cannot interrupt a running writer", async (t) => {
  const f = pilot(t);
  const b = f.session(thread(), 100);
  const run = await b.exec(
    "timer",
    { script: "echo ready; read x; echo saved > acknowledged", pty: true },
    yes,
  );
  const id = run.info.id;
  await until(b, id, (r) => r.output.length > 0);
  await delay(350);
  assert.ok(b.state.instance);
  await b.request({ kind: "input", id, key: "release", epoch: 0, text: "done\n" });
  assert.equal((await until(b, id)).info.state, "succeeded");
  const untilIdle = now() + 30000;
  while (b.state.instance && now() < untilIdle) await delay(25);
  assert.equal(b.state.instance, null);
  assert.equal(f.read("acknowledged"), "saved\n");
});

test("Agent recovery retrieves the original command after a missing tool reply", async (t) => {
  const f = pilot(t);
  const b = f.session(thread());
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const w = await workspace(f.p, (q, ...a) => db.prepare(q).all(...a), undefined, b);
  const service = w.compute!;
  const name = "weave_shell",
    args = { command: "echo once >> counter; echo evidence" };
  const resolved = service.resolve({ ...w.defaults, name, args, home: null })!;
  const target = { ...resolved, ...(await service.pin!(resolved)) };
  const op: import("../native/types.ts").Operation = {
    service: "compute",
    name,
    args,
    key: "once/1",
    target,
    task: 1 as import("../native/types.ts").Operation["task"],
    callId: "1",
  };
  let r = await service.start(op);
  while (r?.state === "retry") r = await service.reconcile!(op);
  assert.equal(r?.state, "succeeded");
  assert.match(r!.text!, /evidence/);
  const id = ((await b.lookup(op.key)) as ExecutionReport).info.id;
  db.exec("UPDATE agent_receipts SET receipt=NULL");
  assert.equal((await service.reconcile!(op))?.text, r?.text);
  assert.equal((await service.start(op))?.text, r?.text);
  assert.equal((await service.reconcile!({ ...op, args: { command: "different" } }))?.state, "unknown");
  assert.equal(((await b.lookup(op.key)) as ExecutionReport).info.id, id);
  assert.equal(f.read("counter"), "once\n");
});
