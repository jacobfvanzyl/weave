// The deployed bundle, with every upstream request intercepted. No vendor
// login, real command, external storage or model service in this suite.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { computer } from "../../scripts/computer-admin.ts";
import { childId } from "../../scripts/fly-admin.ts";
import { kept } from "../stopped.ts";
import { Response, WebSocketPair } from "miniflare";
import { actions, configuration, endpoint, version, allowance } from "../../compute/sprites/assigned.ts";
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
async function fixture(t: TestContext) {
  const entry = () => ({
    organization: "test-org",
    machine: {
      name: "weave-" + randomUUID(),
      id: randomUUID(),
      label: "owner-" + randomUUID(),
      spendCents: allowance,
    },
    token: randomBytes(32).toString("base64url"),
  });
  const f = {
    grant: entry(),
    phase: "cold",
    extra: false,
    cents: allowance,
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
    dev.outboundService = {
      type: "fetcher",
      async handler(req) {
        const { organization, machine, token } = f.grant;
        const { name, label, id } = machine;
        const url = new URL(req.url);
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
              expires_at: new Date(Date.now() + 5400000).toISOString(),
              caveats: [
                { type: "Sprites", body: { sprites: { [id]: f.extra ? [...actions, "update"] : actions } } },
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
                month_spend_cents: f.missingLimit || f.unsampled ? null : 0,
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
                      assert.deepEqual(files, [["project", encoded("original"), false]]);
                      f.events.push("install");
                      send("weave-installed\n");
                    }
                  } else {
                    assert.match(script, /weave-ready/);
                    f.events.push("setup");
                    send("weave-ready\n");
                  }
                  server.send(Buffer.from([3, 0]));
                } else {
                  assert.equal(argv.at(-1), command);
                  f.events.push("launch");
                  f.launches++;
                  send("done");
                  f.release = () => server.send(Buffer.from([3, 7]));
                  if (!f.delay) f.release();
                }
              } catch {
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
      captureTicket?: string;
      pending?: { operation: string; digest: string };
    }>("compute/status");
  return { f, p, mac, ipad, confirmed, status, entry };
}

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

test("a larger tree blocks paid allocation and plans but still accepts direct edits", options, async (t) => {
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
