// The deployed bundle, with every upstream request intercepted. No vendor
// login, real command, external storage or model service in this suite.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, statSync } from "node:fs";
import { bootstrapReplica } from "../../compute/sprites/stream.ts";
import { python } from "./replica.ts";
import { importTree } from "../../scripts/tree-import.ts";
import { backup, verifyArchive } from "../../scripts/tree-backup.ts";
import { tmpdir } from "node:os";
import { computer } from "../../scripts/computer-admin.ts";
import { program } from "../../compute/commands.ts";
import { Api } from "../../compute/sprites/api.ts";
import { linux } from "../linux.ts";
import { childId } from "../../scripts/fly-admin.ts";
import { kept } from "../stopped.ts";
import { Response, WebSocketPair } from "miniflare";
import { simulatedAccount } from "./subscription.ts";
import {
  actions,
  configuration,
  endpoint,
  version,
  allowance,
  grantId,
  reusableActions,
  monthlyCents,
  type Assignment,
} from "../../compute/sprites/assigned.ts";
import { privateTree, bootstrap } from "./private.ts";
import { control } from "./process.ts";
import { pair } from "./client.ts";

const options = { skip: process.env.WEAVE_TEST_PRIVATE !== "1", timeout: 60000 };
test("local receipts accept only a child ID for revocation", () => {
  const parent = "a".repeat(32);
  assert.ok(!childId.safeParse(parent).success);
  assert.ok(childId.safeParse(parent + ":" + "b".repeat(64)).success);
  assert.ok(!childId.safeParse(parent + "/../" + parent).success);
});

test("interactive Bash has a short prompt without exposing provider or lease identifiers", () => {
  const machine = {
    name: "weave-" + randomUUID(),
    label: "owner-" + randomUUID(),
    id: randomUUID(),
    spendCents: monthlyCents,
    reusable: true,
  } as const;
  const profile = linux("working", "Working Tree", "fly-sprite").placement.profile;
  const request = new Error("captured");
  const cmds: string[][] = [];
  const api = new Api(
    { organization: "test-org", token: "fixture", endpoint },
    profile,
    (url) => {
      cmds.push(new URL(url).searchParams.getAll("cmd"));
      throw request;
    },
    undefined,
    machine,
  );
  const home = { environment: "weave-env-" + randomUUID(), directory: "/var/tmp/weave-work-" + randomUUID() };
  const terminal = program({ name: "weave_terminal", args: { shell: "bash" } });
  const command = program({ name: "weave_shell", args: { command: "ls" } });
  assert.ok(terminal && command);
  assert.throws(() => api.connect(machine, { ...home, program: terminal }), request);
  assert.throws(() => api.connect(machine, { ...home, program: command }), request);
  assert.ok(
    cmds[0].includes("USER=weave") && cmds[0].includes("LOGNAME=weave") && cmds[0].includes("PS1=weave $ "),
  );
  assert.deepEqual(cmds[0].slice(-4), ["/bin/bash", "--noprofile", "--norc", "-i"]);
  assert.ok(!cmds[1].some((arg) => arg.startsWith("PS1=")));
  assert.deepEqual(cmds[1].slice(-3), ["/bin/bash", "-c", "ls"]);
});

const command = "echo result > project && exit 7";
const encoded = (text: string) => Buffer.from(text).toString("base64");
const edit = (revisionId: string, text: string) => ({
  kind: "tree" as const,
  action: {
    kind: "write" as const,
    expected: revisionId,
    data: encoded(text),
    path: "project",
    key: randomUUID(),
  },
});
const read = { kind: "tree" as const, action: { kind: "read" as const, path: "project" } };
async function fixture(t: TestContext, reusable = false) {
  const disk = await mkdtemp(join(tmpdir(), "weave-fly-"));
  t.after(() => rm(disk, { recursive: true, force: true }));
  const account = simulatedAccount();
  const entry = (): Assignment => ({
    organization: "test-org",
    machine: {
      name: "weave-" + randomUUID(),
      id: randomUUID(),
      label: "owner-" + randomUUID(),
      spendCents: reusable ? monthlyCents : allowance,
      ...(reusable ? { reusable: true } : {}),
    },
    token: randomBytes(32).toString("base64url"),
  });
  const f = {
    grant: entry(),
    phase: "cold",
    extra: false,
    cents: reusable ? monthlyCents : allowance,
    spent: 0,
    source: "original",
    disk,
    work: "",
    run: (_work: string) => {},
    beforeTransfer: async () => {},
    cleaned: [] as string[],
    loseClean: false,
    failClean: false,
    last: null as null | number,
    launches: 0,
    events: [] as string[],
    bad: [] as string[],
    delay: false,
    release: () => {},
    loseDelete: false,
    failCapture: false,
    missingLimit: false,
    unsampled: false,
  };
  const p = await privateTree(t, (c, dev) => {
    c.env!.COMPUTE = { type: "durable-object", worker: c.name, exportName: "Compute" };
    c.exports!.Compute = { type: "durable-object", storage: "sqlite" };
    account.configure(c, dev);
    const prior = dev.outboundService;
    if (prior?.type !== "fetcher") throw Error("Missing simulated model");
    dev.outboundService = {
      type: "fetcher",
      async handler(req, ctx) {
        const { organization, machine, token } = f.grant;
        const { name, label, id } = machine;
        const url = new URL(req.url);
        if (url.origin !== endpoint) {
          assert.ok(!req.headers.get("authorization")?.includes(token));
          return prior.handler(req, ctx);
        }
        try {
          if (
            url.origin !== endpoint ||
            req.headers.get("authorization") !== "Bearer " + token ||
            req.headers.get("sprites-api-version") !== version ||
            req.url.includes(token)
          )
            throw Error("wrong scope");
          const path = "/v1/sprites/" + name;
          if (req.method === "GET" && url.pathname === "/v1/tokens/self") {
            f.events.push("scope");
            return Response.json({
              format: "macaroon",
              max_child_ttl: 0,
              expires_at: new Date(Date.now() + (reusable ? 31536000_000 : 5400000)).toISOString(),
              caveats: [
                {
                  type: "Sprites",
                  body: {
                    sprites: {
                      [id]: f.extra ? [...actions, "update"] : reusable ? reusableActions : actions,
                    },
                  },
                },
              ],
            });
          }
          if (req.method === "GET" && url.pathname === path) {
            if (f.phase === "gone") return new Response(null, { status: 404 });
            return Response.json({
              id,
              name,
              organization,
              labels: [label],
              backend: "sprites_2",
              status: f.phase,
              secret_env_names: [],
              last_running_at: f.last,
              url_settings: { auth: "sprite" },
              config: { ...configuration, init: "auto" },
              spend_limit: {
                amount_cents: f.cents,
                month_spend_cents: f.missingLimit || f.unsampled ? null : f.spent,
                ...(f.unsampled ? { spend_estimated_at: null, reached_at: null } : {}),
                reached: false,
              },
            });
          }
          if (req.method === "POST" && url.pathname === path + "/start") {
            assert.equal(f.phase, "cold");
            f.events.push("start");
            f.phase = "running";
            f.last = Date.now();
            return new Response("running");
          }
          if (req.method === "POST" && url.pathname === path + "/stop") {
            assert.deepEqual(await req.json(), { cold: true });
            f.events.push("stop");
            f.phase = "cold";
            return new Response("stopped");
          }
          if (req.method === "DELETE" && url.pathname === path) {
            assert.equal(f.phase, "cold");
            f.events.push("delete");
            f.phase = "gone";
            return new Response(null, { status: f.loseDelete ? 502 : 204 });
          }
          if (url.pathname === path + "/exec" && req.headers.get("upgrade") === "websocket") {
            assert.equal(f.phase, "running");
            const argv = url.searchParams.getAll("cmd");
            for (const opt of [
              "--no-new-privs",
              "--clear-groups",
              "--mount-proc",
              "--kill-child",
              "--pid",
              "--reuid=23456",
              "--foreground",
            ])
              assert.ok(argv.includes(opt));
            assert.equal(url.searchParams.get("dir"), "/var/tmp");
            assert.equal(url.searchParams.get("path"), "/usr/bin/sudo");
            const [client, server] = Object.values(new WebSocketPair());
            server.accept();
            if (argv.at(-1) === bootstrapReplica) {
              assert.ok(reusable);
              await f.beforeTransfer();
              let opening = true;
              const peer = python(
                disk,
                (bytes) => {
                  if (server.readyState === 1) server.send(new Uint8Array(bytes));
                },
                (frame) => {
                  if (!opening || frame[0] !== 0 || frame[1] !== 0) return;
                  const value = JSON.parse(frame.subarray(9).toString());
                  assert.equal(value.kind, "open");
                  assert.ok(["capture", "install"].includes(value.mode));
                  f.events.push(value.mode);
                  opening = false;
                },
              );
              server.addEventListener("message", (e) => peer.send(Buffer.from(e.data as ArrayBuffer)));
              server.addEventListener("close", () => peer.end());
              server.send(JSON.stringify({ type: "session_info", session_id: "replica-1", tty: false }));
              return new Response(null, { status: 101, webSocket: client });
            }
            const chunks: Buffer[] = [];
            const send = (s: string) => server.send(Buffer.concat([Buffer.from([1]), Buffer.from(s)]));
            server.addEventListener("message", (e) => {
              try {
                const data = Buffer.from(e.data as ArrayBuffer);
                if (data[0] === 0) {
                  chunks.push(data.subarray(1));
                  return;
                }
                assert.deepEqual(data, Buffer.from([4]));
                if (argv.at(-1) === "-s") {
                  const script = Buffer.concat(chunks).toString("utf8");
                  assert.ok(!script.includes(token));
                  if (script.includes("WEAVE_COPY")) {
                    const match = /transfer\(\*json\.loads\(decode\('([A-Za-z0-9+/=]+)'\)\)\)/.exec(script);
                    assert.ok(match);
                    const [dir, , files] = JSON.parse(Buffer.from(match[1], "base64").toString());
                    assert.match(dir, /^\/var\/tmp\/weave-work-/);
                    if (files === null) {
                      f.events.push("capture");
                      if (f.failCapture) {
                        server.send(Buffer.from([3, 1]));
                        return;
                      }
                      send(JSON.stringify([["project", encoded("result\n"), false]]) + "\n");
                    } else {
                      assert.deepEqual(files, [["project", encoded(f.source), false]]);
                      f.events.push("install");
                      send("weave-installed\n");
                    }
                  } else if (script.includes("WEAVE_REMOVE")) {
                    const removal = script.match(/^\/bin\/rm -rf -- (\/var\/tmp\/weave-env-[a-f0-9-]{36})$/m);
                    assert.ok(removal);
                    f.events.push("clean");
                    f.cleaned.push(removal[0]);
                    if (f.loseClean || f.failClean) {
                      f.loseClean = false;
                      server.close(1011);
                      return;
                    }
                    send("weave-clean\n");
                  } else {
                    assert.match(script, /weave-ready/);
                    f.events.push("setup");
                    send("weave-ready\n");
                  }
                  server.send(Buffer.from([3, 0]));
                } else {
                  assert.equal(argv.at(-1), command);
                  if (reusable) {
                    const folder = argv[argv.indexOf("-C") + 1];
                    assert.match(folder, /^\/var\/tmp\/weave-work-[a-f0-9-]{36}$/);
                    const work = join(disk, basename(folder));
                    if (f.work) assert.equal(f.work, work);
                    f.work = work;
                    assert.equal(readFileSync(join(work, "project"), "utf8"), f.source);
                    writeFileSync(join(work, "project"), "result\n");
                    f.run(work);
                  }
                  f.events.push("launch");
                  f.launches++;
                  send("done");
                  f.release = () => server.send(Buffer.from([3, 7]));
                  if (!f.delay) f.release();
                }
              } catch (error) {
                if (process.env.WEAVE_TEST_HELPER_TRACE === "1") console.error(error);
                f.bad.push("frame");
                server.close(1011);
              }
            });
            server.send(JSON.stringify({ type: "session_info", session_id: "exec-1", tty: false }));
            return new Response(null, { status: 101, webSocket: client });
          }
          throw Error("unexpected operation");
        } catch {
          f.bad.push(req.method + " refused");
          return new Response(null, { status: 403 });
        }
      },
    };
  });
  t.after(() => assert.deepEqual(f.bad, []));
  const base = await p.operator<{ revisionId: string }>("tree/initialize", bootstrap);
  const mac = await pair(p);
  const ipad = await pair(p);
  const response = await mac.catalog(edit(base.revisionId, "original"));
  assert.ok(response.kind === "tree" && response.result.kind === "saved");
  const confirmed = response.result.revision;
  const status = () =>
    p.operator<{
      state: string;
      id?: string;
      reservedCents: number;
      limitCents?: number;
      grantId?: string;
      reusable?: boolean;
      captureTicket?: string;
      cleanupTicket?: string;
      pending?: { operation: string; digest: string };
    }>("compute/status");
  return { f, p, mac, ipad, confirmed, status, entry, account };
}

test(
  "both devices can inspect and follow a Process during slow checkout and publication",
  options,
  async (t) => {
    const { f, p, mac, ipad } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    const gates = ["starting", "publishing"].map((state) => ({
      state,
      open: Promise.withResolvers<void>(),
      resume: Promise.withResolvers<void>(),
    }));
    let index = 0;
    f.beforeTransfer = async () => {
      const gate = gates[index++];
      gate.open.resolve();
      await gate.resume.promise;
    };
    const { id, approval } = await control(mac).plan(command, "slow");
    const deadlines: ReturnType<typeof setTimeout>[] = [];
    try {
      await control(mac).action({ kind: "start", id, approval });
      for (const gate of gates) {
        await gate.open.promise;
        let timedOut = false;
        deadlines.push(
          setTimeout(() => {
            timedOut = true;
            gate.resume.resolve();
          }, 5000),
        );
        const [info, logs] = await Promise.all([
          control(ipad).action({ kind: "inspect", id }),
          control(mac).action({ kind: "logs", id, cursor: 0, screen: true }),
        ]);
        assert.ok(!timedOut, "read stalled on transfer");
        assert.ok(info.kind === "status" && logs.kind === "logs");
        assert.equal(info.process.state, gate.state);
        assert.equal(logs.process.state, gate.state);
        if (gate.state === "starting") assert.equal(logs.next, 0);
        else assert.equal(info.process.exitCode, 7);
        gate.resume.resolve();
      }
      const receipt = await control(ipad).until(id, (job) => job.published != null);
      assert.equal(receipt.exitCode, 7);
      assert.equal(f.launches, 1);
    } finally {
      for (const d of deadlines) clearTimeout(d);
      for (const gate of gates) gate.resume.resolve();
    }
  },
);

test("only an owner can authorize a fresh, scoped, budgeted Computer", options, async (t) => {
  const { f, p, status, mac } = await fixture(t);
  assert.equal((await status()).state, "empty");
  const choices = await control(mac).action({ kind: "resources" });
  assert.ok(choices.kind === "resources" && choices.choices.options.length === 0);
  assert.equal((await p.post("compute/authorize", f.grant, "wrong")).status, 404);
  assert.deepEqual(f.events, []);
  f.extra = true;
  assert.equal((await p.post("compute/authorize", f.grant)).status, 400);
  f.extra = false;
  f.missingLimit = true;
  assert.equal((await p.post("compute/authorize", f.grant)).status, 400);
  f.missingLimit = false;
  f.last = 1;
  assert.equal((await p.post("compute/authorize", f.grant)).status, 400);
  f.last = null;
  await p.operator("compute/authorize", f.grant);
  const after = await status();
  assert.equal(after.state, "ready");
  assert.equal(after.reservedCents, 0);
  assert.ok(!JSON.stringify(after).includes(f.grant.token));
  assert.deepEqual(await p.operator("compute/authorize", f.grant), after);
  const tty = await control(mac).action({ kind: "plan", key: "terminal", shell: "bash" });
  assert.ok(
    tty.kind === "plan" && tty.summary.includes("publish on exit") && tty.summary.includes("Terminal"),
  );
  assert.equal(f.phase, "cold");
});

test(
  "exit 7, a lost deletion reply and a second device recover one publication without another launch",
  options,
  async (t) => {
    const { f, p, mac, ipad, status, entry } = await fixture(t);
    await p.operator("compute/authorize", f.grant);
    await p.restart();
    const plan = await control(mac).plan(command);
    const stale = await control(mac).plan(command, "not-started");
    assert.match(plan.summary, /fly-sprite/);
    assert.match(plan.summary, /Reserve USD 0\.100000/);
    assert.doesNotMatch(plan.summary, /Maximum |simulation|No charge/);
    assert.deepEqual(f.events, ["scope"]);
    const { id, approval } = plan;
    f.unsampled = true;
    f.loseDelete = true;
    const start = { kind: "start", id, approval } as const;
    await control(ipad).action(start);
    const result = await control(mac).until(id, (a) => a.state === "failed");
    assert.equal(result.exitCode, 7);
    assert.equal(result.published, 3);
    assert.deepEqual(f.events, [
      "scope",
      "start",
      "setup",
      "install",
      "setup",
      "launch",
      "stop",
      "start",
      "capture",
      "stop",
      "delete",
    ]);
    const latest = await ipad.catalog(read);
    assert.ok(
      latest.kind === "tree" && latest.result.kind === "read" && latest.result.data === encoded("result\n"),
    );
    assert.equal((await status()).reservedCents, 10);
    await p.restart();
    await control(ipad).action(start);
    assert.equal(f.launches, 1);
    assert.equal((await status()).state, "retired");
    const choices = await control(ipad).action({ kind: "resources" });
    assert.ok(choices.kind === "resources" && choices.choices.options.length === 0);
    f.grant = entry();
    f.phase = "cold";
    f.last = null;
    f.unsampled = false;
    await p.operator("compute/authorize", f.grant);
    const current = await status();
    assert.equal(current.state, "ready");
    assert.equal(current.reservedCents, 0);
    assert.equal(current.id, f.grant.machine.id);
    await assert.rejects(control(ipad).action({ kind: "start", id: stale.id, approval: stale.approval }));
    assert.equal(f.launches, 1);
    const history = await control(ipad).action({ kind: "inspect", id });
    assert.ok(history.kind === "status" && history.process.exitCode === 7 && history.process.published === 3);
  },
);

test("newer edits win, and an owner can rescue the exact stopped copy after restart", options, async (t) => {
  const { f, p, mac, ipad, status, confirmed, entry } = await fixture(t);
  await p.operator("compute/authorize", f.grant);
  const { id, approval } = await control(mac).plan(command);
  f.delay = true;
  await control(mac).action({ kind: "start", id, approval });
  await control(ipad).until(id, (a) => a.state === "running");
  const saved = await ipad.catalog(edit(confirmed, "my edit"));
  assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
  f.release();
  await control(ipad).until(id, (a) => a.state === "conflict");
  assert.equal(f.phase, "cold");
  assert.equal(f.launches, 1);
  const value = await status();
  assert.equal(value.state, "pending");
  assert.ok(value.pending);
  assert.equal((await p.post("compute/authorize", entry())).status, 400);
  assert.equal((await p.post("compute/rescue", { digest: value.pending.digest }, "wrong")).status, 404);
  await p.restart();
  assert.equal((await p.post("compute/rescue", { digest: "f".repeat(64) })).status, 400);
  const recovered = await p.operator<{ data: string }>("compute/rescue", { digest: value.pending.digest });
  assert.deepEqual(JSON.parse(Buffer.from(recovered.data, "base64").toString()), [
    ["project", encoded("result\n"), false],
  ]);
  const latest = await ipad.catalog(read);
  assert.ok(
    latest.kind === "tree" && latest.result.kind === "read" && latest.result.data === encoded("my edit"),
  );
  assert.equal(f.launches, 1);
  assert.equal(f.phase, "cold");
  const directory = await mkdtemp(join(tmpdir(), "weave-rescue-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const rescue = join(directory, "recovered");
  await computer("computer-rescue", rescue, directory, p.operator);
  assert.equal(await readFile(join(rescue, "files", "project"), "utf8"), "result\n");
  await assert.rejects(computer("computer-rescue", rescue, directory, p.operator));
  await assert.rejects(computer("computer-keep-both", "f".repeat(64), directory, p.operator));
  assert.equal((await p.post("compute/keep-both", value.pending, "wrong")).status, 404);
  assert.equal(
    (await p.post("compute/keep-both", { ...value.pending, operation: "computer-other" })).status,
    400,
  );
  const savedBoth = kept.parse(
    await computer("computer-keep-both", value.pending.digest, directory, p.operator),
  );
  assert.equal(savedBoth.revision, 4);
  const finished = await control(mac).until(id, (a) => a.state === "failed");
  assert.equal(finished.published, 4);
  assert.ok(finished.detail.includes(savedBoth.folder));
  assert.equal(f.phase, "gone");
  await p.restart();
  assert.deepEqual(await p.operator("compute/keep-both", value.pending), savedBoth);
  const separate = await ipad.catalog({
    kind: "tree",
    action: { kind: "read", path: savedBoth.folder + "/files/project" },
  });
  assert.ok(
    separate.kind === "tree" &&
      separate.result.kind === "read" &&
      separate.result.data === encoded("result\n"),
  );
  const original = await mac.catalog(read);
  assert.ok(
    original.kind === "tree" &&
      original.result.kind === "read" &&
      original.result.data === encoded("my edit"),
  );
  assert.equal((await status()).state, "retired");
  assert.equal(f.launches, 1);
});

test(
  "unreadable output stops cold boots and only a fresh owner ticket can retry the scan",
  options,
  async (t) => {
    const { f, p, mac, ipad, status, entry } = await fixture(t);
    f.failCapture = true;
    await p.operator("compute/authorize", f.grant);
    const { id, approval } = await control(mac).plan(command);
    const start = { kind: "start", id, approval } as const;
    const scans = () => f.events.filter((x) => x === "capture").length;
    await control(ipad).action(start);
    await control(ipad).until(id, (a) => a.state === "conflict");
    assert.equal(scans(), 2);
    assert.equal(f.phase, "cold");
    const pending = await status();
    assert.equal(pending.state, "pending");
    const ticket = pending.captureTicket;
    assert.ok(ticket);
    assert.equal(pending.pending, undefined);
    await p.restart();
    assert.equal((await status()).captureTicket, ticket);
    assert.equal((await p.post("compute/authorize", entry())).status, 400);
    assert.equal((await p.post("compute/retry-capture", { ticket }, "wrong")).status, 404);
    assert.equal((await p.post("compute/retry-capture", { ticket: randomUUID() })).status, 400);
    await control(mac).action(start);
    assert.equal(scans(), 2);
    f.failCapture = false;
    await p.operator("compute/retry-capture", { ticket });
    assert.equal((await p.post("compute/retry-capture", { ticket })).status, 400);
    const job = await control(ipad).until(id, (a) => a.state === "failed");
    assert.equal(job.exitCode, 7);
    assert.equal(job.published, 3);
    assert.equal(scans(), 3);
    assert.equal(f.launches, 1);
    assert.equal(f.phase, "gone");
  },
);

test("a larger tree blocks disposable snapshots but still accepts direct edits", options, async (t) => {
  const { f, p, mac, ipad, confirmed } = await fixture(t);
  const ready = await p.operator<{ revisionId: string }>("tree/prepare-computer");
  assert.equal(ready.revisionId, confirmed);
  assert.equal((await p.post("tree/prepare-computer", {}, "wrong")).status, 404);
  let head = confirmed;
  for (let i = 0; i < 4; i++) {
    const request = edit(head, "x".repeat(256 * 1024));
    request.action.path = "large-" + i;
    const saved = await mac.catalog(request);
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    head = saved.result.revision;
  }
  assert.equal(await p.operator("tree/prepare-computer"), null);
  // Even if the guard regresses an invalid organization cannot reach flyctl.
  const root = await mkdtemp(join(tmpdir(), "weave-size-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const check = await computer("computer-provision", "not a slug", root, p.operator);
  assert.ok("reason" in check && check.reason?.includes("No Computer was requested"));
  assert.deepEqual(f.events, []);
  // An already funded machine must remain cold until the tree fits again.
  await p.operator("compute/authorize", f.grant);
  await assert.rejects(control(ipad).plan(command, "too-large"));
  assert.deepEqual(f.events, ["scope"]);
  const request = edit(head, "short");
  request.action.path = "large-1";
  const saved = await ipad.catalog(request);
  assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
  const plan = await control(mac).plan(command, "fits");
  assert.ok(plan.summary.includes("Reserve USD"));
  assert.deepEqual(f.events, ["scope"]);
  assert.equal(f.phase, "cold");
});

test("two Project plans share one Sprite and publish only to the original Project", options, async (t) => {
  const { f, p, mac, ipad, status } = await fixture(t, true);
  await p.operator("compute/authorize", f.grant);
  const plan = async (name: string) => {
    const created = await mac.catalog({ kind: "createProject", key: name, name });
    assert.equal(created.kind, "project");
    const project = created.project.id;
    const list = await ipad.catalog({ kind: "projectTree", project, action: { kind: "list" } });
    assert.ok(list.kind === "tree" && list.result.kind === "list");
    const saved = await mac.catalog({
      kind: "projectTree",
      project,
      action: edit(list.result.revision, name).action,
    });
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    const planned = await ipad.catalog({
      kind: "projectProcess",
      project,
      action: { kind: "plan", key: name, command },
    });
    assert.ok(planned.kind === "process" && planned.result.kind === "plan", JSON.stringify(planned));
    const { id, approval } = planned.result;
    return { project, action: { kind: "start" as const, id, approval }, name };
  };
  const a = await plan("red"),
    b = await plan("blue");
  assert.equal(
    (await ipad.catalog({ kind: "projectProcess", project: b.project, action: a.action })).kind,
    "error",
  );
  assert.equal(
    (
      await mac.catalog({
        kind: "projectProcess",
        project: b.project,
        action: { kind: "plan", key: "red", command },
      })
    ).kind,
    "error",
  );
  const dirs = new Set<string>();
  for (const run of [a, b]) {
    f.work = "";
    f.source = run.name;
    f.delay = true;
    const started = Promise.withResolvers<void>();
    f.run = () => started.resolve();
    await p.restart();
    await control(mac).action(run.action);
    await started.promise;
    try {
      const attempt = await ipad.catalog({
        kind: "projectProcess",
        project: run === a ? b.project : a.project,
        action: { kind: "resources" },
      });
      assert.equal(attempt.kind, "error");
    } finally {
      f.release();
    }
    const info = await control(ipad).until(run.action.id, (j) => !!j.published);
    assert.equal(info.tree, run.project);
    assert.equal(info.exitCode, 7);
    assert.equal(info.published, 3);
    dirs.add(f.work);
    const saved = await ipad.catalog({ kind: "projectTree", project: run.project, action: read.action });
    assert.ok(saved.kind === "tree" && saved.result.kind === "read");
    assert.equal(atob(saved.result.data), "result\n");
    assert.equal((await status()).limitCents, 500);
  }
  assert.equal(dirs.size, 2);
  assert.equal(f.launches, 2);
  const untouched = await mac.catalog(read);
  assert.ok(
    untouched.kind === "tree" &&
      untouched.result.kind === "read" &&
      atob(untouched.result.data) === "original",
  );
  await control(mac).action(a.action);
  assert.equal(f.launches, 2);
});

test(
  "one private Sprite serves both devices, retaining verified files after restart and scoped rotation",
  options,
  async (t) => {
    const { f, p, mac, ipad, status, entry } = await fixture(t, true);
    const { machine } = f.grant;
    const assign = () => p.operator("compute/authorize", f.grant);
    f.extra = true;
    assert.equal((await p.post("compute/authorize", f.grant)).status, 400);
    f.extra = false;
    f.cents = allowance;
    assert.equal((await p.post("compute/authorize", f.grant)).status, 400);
    f.cents = monthlyCents;
    await assign();
    const before = await status();
    assert.equal(before.limitCents, 500);
    assert.equal(before.reusable, true);
    assert.equal(before.grantId, await grantId(f.grant.token));
    assert.equal((await p.post("compute/authorize", entry())).status, 400);
    f.loseClean = true;
    for (const [i, device] of [ipad, mac].entries()) {
      const { id, approval, summary } = await control(device).plan(command, "separate-" + i);
      assert.match(summary, /Shared USD 5\.00 monthly limit/);
      assert.doesNotMatch(summary, /Reserve|No charge/);
      const start = { kind: "start", id, approval } as const;
      await control(device).action(start);
      const result = await control(mac).until(id, (a) => a.state === "failed");
      assert.equal(result.exitCode, 7);
      assert.equal(result.published, 3);
      const after = await status();
      assert.equal(after.id, machine.id);
      assert.equal(after.state, "ready");
      assert.equal(after.reservedCents, 0);
      assert.equal(f.phase, "cold");
      assert.equal(f.events.includes("delete"), false);
      assert.equal(f.launches, i + 1);
      await p.restart();
      await control(ipad).action(start);
      assert.equal(f.launches, i + 1);
      if (!i) {
        assert.equal(f.cleaned.length, 2);
        assert.equal(f.cleaned[0], f.cleaned[1]);
        f.spent = 2;
        f.source = "result\n";
        f.grant.token = entry().token;
        await assign();
        assert.notEqual((await status()).grantId, before.grantId);
        assert.equal((await status()).grantId, await grantId(f.grant.token));
      }
    }
    assert.equal(f.cleaned.length, 3);
    assert.notEqual(f.cleaned[1], f.cleaned[2]);
    assert.equal(f.events.filter((e) => e === "capture").length, 2);
    f.spent = monthlyCents;
    const { id, approval } = await control(mac).plan(command, "exhausted");
    await control(ipad).action({ kind: "start", id, approval });
    const refused = await control(mac).until(id, (a) => a.state === "failed");
    assert.equal(refused.exitCode, null);
    assert.equal(f.launches, 2);
    assert.equal(f.phase, "cold");
  },
);

test(
  "new Pi Thread can propose a shell without waking the personal Sprite, and the other device approves",
  options,
  async (t) => {
    const { f, p, mac, ipad, status, account } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    await account.login(p);
    const id = await mac.create("lazy");
    const a = await mac.thread(id);
    let first = true;
    account.usage.reply = () => {
      if (!first) return "Done.";
      first = false;
      return { call_id: "shell", name: "weave_shell", arguments: JSON.stringify({ command }) };
    };
    await a.submit("use", "Run");
    const { pending } = await a.until("state", (s) => !!s.pending);
    assert.match(JSON.stringify(a.log), /5\.00 monthly/);
    assert.deepEqual(f.events, ["scope"]);
    a.close();
    await p.restart();
    const b = await ipad.thread(id);
    assert.equal(b.initial.pending, pending);
    b.send({
      kind: "command",
      generation: b.generation,
      key: "decide",
      turnId: "use",
      action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
    });
    await b.until("entry", (e) => e.item.kind === "turnEnded");
    b.close();
    assert.equal(f.launches, 1);
    assert.equal(f.phase, "cold");
    assert.equal((await status()).state, "ready");
    assert.equal((await p.operator<{ revision: number }>("tree/verify")).revision, 3);
    assert.ok(!JSON.stringify(account.usage.requests).includes(f.grant.token));
    assert.deepEqual(account.usage.rejected, []);
  },
);

test(
  "lost reusable cleanup stops after two attempts, owner recovery only repeats the cleanup",
  options,
  async (t) => {
    const { f, p, mac, ipad, status } = await fixture(t, true);
    await p.operator("compute/authorize", f.grant);
    f.failClean = true;
    const { id, approval } = await control(mac).plan(command);
    await control(ipad).action({ kind: "start", id, approval });
    const end = Date.now() + 12000;
    let value = await status();
    while (!value.cleanupTicket && Date.now() < end) {
      await new Promise((resolve) => setTimeout(resolve, 140));
      value = await status();
    }
    assert.equal(value.state, "pending");
    assert.ok(value.cleanupTicket);
    const ticket = value.cleanupTicket;
    assert.equal(f.cleaned.length, 2);
    assert.equal(f.phase, "cold");
    assert.equal((await p.operator<{ revision: number }>("tree/verify")).revision, 3);
    await p.restart();
    assert.equal((await status()).cleanupTicket, ticket);
    assert.equal((await p.post("compute/retry-cleanup", { ticket }, "wrong")).status, 404);
    assert.equal((await p.post("compute/retry-cleanup", { ticket: randomUUID() })).status, 400);
    f.failClean = false;
    await p.operator("compute/retry-cleanup", { ticket });
    assert.equal((await p.post("compute/retry-cleanup", { ticket })).status, 400);
    const info = await control(mac).until(id, (a) => a.state === "failed");
    assert.equal(info.published, 3);
    assert.equal(f.launches, 1);
    assert.equal(f.cleaned.length, 3);
    assert.equal(f.events.filter((e) => e === "capture").length, 1);
    assert.equal((await status()).state, "ready");
  },
);

test(
  "large private overlay resumes after an interrupted upload and one lost commit response, replays and rescues a conflict",
  { ...options, timeout: 180000 },
  async (t) => {
    const { f, p, mac, ipad, status } = await fixture(t, true);
    const project = join(f.disk, "src");
    const receipts = join(f.disk, "progress");
    mkdirSync(project);
    const big = randomBytes((5 << 20) + 123);
    writeFileSync(join(project, "blob"), big, { mode: 0o700 });
    writeFileSync(join(project, "build"), "script", { mode: 0o700 });
    writeFileSync(join(project, ".env"), "private");
    mkdirSync(join(project, "target"));
    writeFileSync(join(project, "target", "ignored"), "generated");
    for (let i = 0; i < 520; i++) writeFileSync(join(project, "a" + i), String(i));
    const preview = await importTree(project, undefined, receipts, p.operator);
    assert.ok("approval" in preview && preview.approval);
    assert.equal(preview.replaced, 0);
    assert.equal(preview.files, 522);
    assert.equal(preview.changed, 522);
    const original = await p.operator("tree/status");
    assert.equal((await p.post("tree/import", { kind: "stage" }, "wrong")).status, 404);
    assert.equal((await p.post("tree/import", { kind: "stage" })).status, 400);
    assert.equal((await p.post("tree/status", { data: "x".repeat(20000) })).status, 404);
    const { approval } = preview;
    const run = () => importTree(project, approval, receipts, transmit);
    let stages = 0,
      parts = 0,
      lost = false;
    const transmit = async (method: string, data?: object) => {
      const response = await p.operator(method, data);
      if (data && "kind" in data) {
        if (data.kind === "stage" && ++stages === 2) throw Error("upload interrupted");
        if (data.kind === "part") parts++;
        if (data.kind === "publish" && !lost) {
          lost = true;
          throw Error("lost response");
        }
      }
      return response;
    };
    writeFileSync(join(project, "a1"), "changed");
    await assert.rejects(run(), /Source or approval changed/);
    writeFileSync(join(project, "a1"), "1");
    await assert.rejects(run(), /upload interrupted/);
    assert.deepEqual(await p.operator("tree/status"), original);
    await p.restart();
    await assert.rejects(run(), /lost response/);
    assert.equal(stages, 8);
    assert.equal(parts, 2);
    await p.restart();
    const confirmed = await run();
    assert.ok("published" in confirmed && confirmed.published);
    assert.equal(confirmed.published.revision, 3);
    assert.equal(stages, 8);
    assert.equal(parts, 2);
    const remote = await ipad.catalog({ kind: "tree", action: { kind: "read", path: "a519" } });
    assert.ok(
      remote.kind === "tree" && remote.result.kind === "read" && remote.result.data === encoded("519"),
    );
    await p.operator("compute/authorize", f.grant);
    f.delay = true;
    f.run = (work) => {
      assert.deepEqual(readFileSync(join(work, "blob")), big);
      assert.ok(statSync(join(work, "build")).mode & 0o100);
      assert.throws(() => statSync(join(work, ".env")));
      assert.throws(() => statSync(join(work, "target")));
      mkdirSync(join(work, "node_modules"));
      writeFileSync(join(work, "node_modules", "cache"), "cache");
      big[8] ^= 1;
      writeFileSync(join(work, "blob"), big);
    };
    const { id, approval: ok } = await control(mac).plan(command, "large");
    const start = { kind: "start", id, approval: ok } as const;
    await control(ipad).action(start);
    await control(mac).until(id, (a) => a.state === "running");
    const save = await ipad.catalog(edit(confirmed.published.revisionId, "my edit"));
    assert.ok(save.kind === "tree" && save.result.kind === "saved");
    f.release();
    await control(mac).until(id, (a) => a.state === "conflict");
    const pending = (await status()).pending;
    assert.ok(pending);
    assert.equal(f.phase, "cold");
    await p.restart();
    assert.equal(
      (
        await p.post(
          "compute/rescue-page",
          { digest: pending.digest, kind: "manifest", cursor: null },
          "wrong",
        )
      ).status,
      404,
    );
    const dest = join(f.disk, "restore");
    await computer("computer-rescue", dest, f.disk, p.operator);
    assert.deepEqual(await readFile(join(dest, "files", "blob")), big);
    assert.ok(statSync(join(dest, "files", "blob")).mode & 0o100);
    assert.throws(() => statSync(join(dest, "files", "node_modules")));
    const both = kept.parse(await computer("computer-keep-both", pending.digest, f.disk, p.operator));
    assert.equal(both.revision, 5);
    await control(mac).until(id, (a) => a.state === "failed" && a.published === 5);
    await p.restart();
    assert.deepEqual(await p.operator("compute/keep-both", pending), both);
    await control(ipad).action(start);
    assert.equal(f.launches, 1);
    assert.equal(f.phase, "cold");
    const again = await run();
    assert.deepEqual(again, confirmed);
    assert.equal(stages, 8);
    const after = await ipad.catalog(read);
    assert.ok(
      after.kind === "tree" && after.result.kind === "read" && after.result.data === encoded("my edit"),
    );
    const recovered = await mac.catalog({
      kind: "tree",
      action: { kind: "read", path: both.folder + "/files/project" },
    });
    assert.ok(
      recovered.kind === "tree" &&
        recovered.result.kind === "read" &&
        recovered.result.data === encoded("result\n"),
    );
    f.delay = false;
    f.source = "my edit";
    f.run = (work) => {
      assert.equal(readFileSync(join(work, "node_modules/cache"), "utf8"), "cache");
      assert.deepEqual(readFileSync(join(work, both.folder, "files", "blob")), big);
      assert.notDeepEqual(readFileSync(join(work, "blob")), big);
    };
    const next = await control(ipad).plan(command, "posted");
    await control(mac).action({ kind: "start", id: next.id, approval: next.approval });
    const done = await control(ipad).until(next.id, (a) => a.state === "failed");
    assert.equal(done.exitCode, 7);
    assert.equal(done.published, 6);
    assert.equal(f.phase, "cold");
    assert.equal(f.launches, 2);
    assert.equal((await p.operator<{ revision: number }>("tree/verify")).revision, 6);
    const archive = await backup(join(f.disk, "copy"), p.operator);
    assert.equal(archive.revision, 6);
    assert.ok(archive.objects > 520);
    const audit = await verifyArchive(p.operator);
    assert.equal(audit.revisionId, archive.revisionId);
  },
);

// Explicit local-only rehearsal. Use a clean git archive in a private
// directory. Neither the source nor its paths may go to an external service.
if (process.env.WEAVE_TEST_PROJECT)
  test(
    "offline project round trip via private R2 and a reusable Computer",
    { ...options, timeout: 600000 },
    async (t) => {
      const source = process.env.WEAVE_TEST_PROJECT!;
      const { p, f, mac, ipad, status } = await fixture(t, true);
      const receipts = join(f.disk, "imports");
      const start = performance.now();
      const measure = (phase: string, extra?: object) =>
        t.diagnostic(JSON.stringify({ phase, ms: Math.round(performance.now() - start), ...extra }));
      const plan = await importTree(source, undefined, receipts, p.operator);
      assert.ok("approval" in plan && plan.approval && plan.entries);
      assert.ok(plan.files >= 1400 && plan.bytes > 20 << 20);
      assert.equal(plan.files, plan.changed);
      assert.equal(plan.replaced, 0);
      measure("preview", { files: plan.files, bytes: plan.bytes, skipped: plan.skipped.length });
      const overlay = await importTree(source, plan.approval, receipts, p.operator);
      assert.ok("published" in overlay && overlay.published);
      assert.equal(overlay.published.revision, 3);
      measure("commit");
      await p.restart();
      const second = await importTree(source, undefined, receipts, p.operator);
      assert.equal(second.changed, 0);
      assert.deepEqual(await p.operator("tree/verify"), { tree: "working", ...overlay.published });
      measure("verified");
      await p.operator("compute/authorize", f.grant);
      let verified = 0;
      f.run = (work) => {
        for (const item of plan.entries) {
          const path = join(work, item.path);
          assert.equal(!!(statSync(path).mode & 0o111), item.executable);
          assert.ok(readFileSync(path).equals(readFileSync(join(source, item.path))));
          verified++;
        }
        if (verified === plan.files) {
          mkdirSync(join(work, "node_modules"));
          writeFileSync(join(work, "node_modules", "local"), "retained");
        } else assert.equal(readFileSync(join(work, "node_modules", "local"), "utf8"), "retained");
      };
      for (let i = 0; i < 2; i++) {
        const { id, approval } = await control(mac).plan(command, "full-" + i);
        await control(ipad).action({ kind: "start", id, approval });
        const end = await control(mac).until(id, (a) => a.state === "failed", 180000);
        assert.equal(end.exitCode, 7);
        assert.equal(end.published, 4);
        assert.equal(f.phase, "cold");
        assert.equal(verified, plan.files * (i + 1));
        f.source = "result\n";
        measure(i ? "warm" : "cold");
        await p.restart();
      }
      assert.equal((await status()).state, "ready");
      assert.equal(f.launches, 2);
      const changed = await ipad.catalog(read);
      assert.ok(
        changed.kind === "tree" &&
          changed.result.kind === "read" &&
          changed.result.data === encoded("result\n"),
      );
      assert.deepEqual(p.outbound, []);
      if (process.env.WEAVE_TEST_PROJECT_COPY) {
        const archive = await backup(process.env.WEAVE_TEST_PROJECT_COPY, p.operator);
        assert.equal(archive.revision, 4);
        measure("export", { objects: archive.objects });
      }
    },
  );
