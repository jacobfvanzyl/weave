// Exercise the production Worker, Rust connector and Holder without reading
// an installed key or connecting to a vendor service.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import WebSocket from "ws";
import type { ComputerRegistration, ComputeAction } from "../../../protocol/thread/v2.ts";
import { connection, edit, fixture, read } from "./fly-fixture.ts";
import { control } from "./process.ts";

const cli = process.env.WEAVE_TEST_TREE_CLI;
const options = { skip: !cli || !process.env.WEAVE_TEST_PRIVATE, timeout: 90000 };
export async function outbound(t: TestContext, project: Awaited<ReturnType<typeof fixture>>, id = "desk") {
  const { p, mac } = project;
  const home = await mkdtemp("/tmp/wc-"); // Keep Holder socket paths short on macOS.
  const env = { HOME: home, XDG_STATE_HOME: home, PATH: "/usr/bin:/bin" };
  const dir = join(home, "weave/computer");
  const run = async (...args: string[]) =>
    (await promisify(execFile)(cli!, ["compute", ...args], { env, cwd: home })).stdout;
  const prepare = () => run("prepare", id, "--url", p.origin);
  const registration = JSON.parse(await prepare()) as ComputerRegistration;
  assert.equal((await stat(join(dir, "key"))).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(await prepare()), registration);
  const children: ReturnType<typeof spawn>[] = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        const done = new Promise((resolve) => child.once("exit", resolve));
        child.kill();
        await done;
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  function start() {
    const c = spawn(cli!, ["compute", "serve"], { env, cwd: home, stdio: "ignore" });
    children.push(c);
    return c;
  }
  async function manage(action: ComputeAction) {
    const reply = await mac.catalog({ kind: "compute", action });
    assert.ok(reply.kind === "compute" && reply.result.kind === "computers", JSON.stringify(reply));
    return reply.result.computers.find((r) => r.registration.id === id)!;
  }
  async function ready(after = 0) {
    for (let i = 0; i < 90; i++) {
      const r = await manage({ kind: "computers" });
      if (r.online && Number(r.lastConnected) > after) return r;
      await delay(125);
    }
    throw Error("Computer failed to connect. Exit " + children.at(-1)?.exitCode);
  }
  async function plan(key: string, command?: string) {
    const jobs = control(mac);
    const menu = await jobs.action({ kind: "resources" });
    assert.equal(menu.kind, "resources");
    const option = menu.choices.options.find((o) => o.computer === id);
    assert.ok(option);
    const approval = await jobs.action({
      kind: "plan",
      key,
      ...(command ? { command } : { shell: "bash" }),
      choice: option.id,
      expected: menu.choices.revision,
    });
    assert.equal(approval.kind, "plan");
    assert.match(approval.summary, /local OS account/);
    return approval;
  }
  async function checkout() {
    const direct = join(dir, "work");
    const names = (await readdir(direct)).filter((n) => /^weave-work-[0-9a-f-]{36}$/.test(n));
    assert.equal(names.length, 1);
    return join(direct, names[0]);
  }
  return { plan, checkout, manage, registration, ready, start, env };
}

test(
  "permanent Computer needs a separate registration, runs with no Sprite, protects its retained checkout",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { mac, ipad, p, f } = project;
    const { registration, manage, start, ready, plan, checkout } = await outbound(t, project);
    const { id, publicKey } = registration;
    const jobs = control(ipad);
    assert.equal((await fetch(p.origin + "/compute/host")).status, 403);
    assert.equal(
      (
        await mac.catalog({
          kind: "compute",
          action: { kind: "register", registration: { ...registration, origin: "https://other.invalid" } },
        })
      ).kind,
      "error",
    );
    const offline = await manage({ kind: "register", registration });
    assert.equal(offline.online, false);
    assert.deepEqual(await manage({ kind: "register", registration }), offline);
    assert.equal(
      (
        await mac.catalog({
          kind: "compute",
          action: { kind: "register", registration: { ...registration, id: "other" } },
        })
      ).kind,
      "error",
    );
    const proposal = await plan(
      "queue",
      'test "$(cat project)" = original || exit 2; printf run; printf changed > project; exit 7',
    );
    assert.match(proposal.summary, /come online/);
    assert.equal(
      (
        await mac.catalog({
          kind: "process",
          action: { kind: "start", id: proposal.id, approval: "0".repeat(64) },
        })
      ).kind,
      "error",
    );
    const launch = { kind: "start" as const, id: proposal.id, approval: proposal.approval };
    await jobs.action(launch);
    await jobs.until(proposal.id, (r) => r.state === "queued");
    start();
    await ready();
    const result = await jobs.until(proposal.id, (r) => r.state === "failed", 25000);
    assert.equal(result.exitCode, 7, JSON.stringify(result));
    assert.equal(result.computer, id);
    assert.equal(result.published, 3);
    const output = await jobs.action({ kind: "logs", id: proposal.id });
    assert.ok(
      output.kind === "logs" &&
        Buffer.concat(output.output.map((c) => Buffer.from(c.data, "base64"))).toString() === "run",
    );
    const file = await mac.catalog(read);
    assert.equal(file.kind, "tree");
    assert.equal(file.result.kind, "read");
    assert.equal(Buffer.from(file.result.data, "base64").toString(), "changed");
    const path = join(await checkout(), "project");
    assert.equal(await readFile(path, "utf8"), "changed");
    await unlink(path);
    const blocked = await plan("local-delete", "touch ran");
    await jobs.action({ kind: "start", id: blocked.id, approval: blocked.approval });
    const failed = await jobs.until(blocked.id, (v) => v.state === "failed");
    assert.equal(failed.startedAt, null);
    await assert.rejects(stat(path));
    await assert.rejects(stat(join(await checkout(), "ran")));
    await writeFile(path, "retained");
    assert.equal((await manage({ kind: "unregister", id, publicKey })).revoked, true);
    assert.equal((await manage({ kind: "computers" })).online, false);
    assert.equal(
      (await mac.catalog({ kind: "compute", action: { kind: "register", registration } })).kind,
      "error",
    );
    await assert.rejects(plan("retired", "true"));
    assert.equal(await readFile(path, "utf8"), "retained");
    assert.deepEqual(f.events, []);
  },
);

test(
  "a live terminal reconnects and accepts input from the second paired device, alongside an idle Sprite",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { mac, ipad, p, f } = project;
    await p.operator("compute/authorize", f.grant);
    const { registration, manage, start, ready, plan } = await outbound(t, project);
    await manage({ kind: "register", registration });
    start();
    const first = await ready();
    const jobs = control(mac);
    const menu = await jobs.action({ kind: "resources" });
    assert.ok(menu.kind === "resources" && menu.choices.options.some((o) => o.computer === "fly-sprite"));
    const { id, approval } = await plan("terminal");
    await jobs.action({ kind: "start", id, approval });
    const terminal = await jobs.until(id, (r) => r.state === "running");
    const other = control(ipad);
    await other.action({
      kind: "input",
      id,
      key: randomUUID(),
      epoch: terminal.epoch,
      text: "export PROOF=retained\n",
    });
    await manage({ kind: "reconnect", id: registration.id });
    await ready(first.lastConnected!);
    const next = await other.action({ kind: "logs", id, screen: true });
    assert.ok(next.kind === "logs" && next.screen !== null);
    await other.action({
      kind: "input",
      id,
      key: randomUUID(),
      epoch: next.process.epoch,
      text: "printf %s $PROOF > project; exit\n",
    });
    const closed = await jobs.until(id, (r) => r.state === "succeeded");
    assert.equal(closed.published, 3);
    const saved = await mac.catalog(read);
    assert.ok(
      saved.kind === "tree" &&
        saved.result.kind === "read" &&
        Buffer.from(saved.result.data, "base64").toString() === "retained",
    );
    assert.equal(f.launches, 0);
  },
);

test(
  "an existing Thread can select an opted-in Host and approve through native Pi without automatic fallback",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { p, f, account, mac, ipad } = project;
    await account.login(p);
    const thread = await mac.thread(await mac.create("placed"));
    const { generation } = thread;
    const menu = async (key: string) => {
      thread.send({ kind: "resource", generation, key, action: { kind: "resources" } });
      const body = await thread.until("resourceResult", (r) => r.key === key);
      assert.equal(body.result.kind, "resources");
      return body.result.choices;
    };
    assert.equal(
      (await menu("before")).options.some((o) => o.computer === "desk"),
      false,
    );
    const { start, ready, manage, registration } = await outbound(t, project);
    await manage({ kind: "register", registration });
    const inventory = await menu("after");
    const option = inventory.options.find((o) => o.computer === registration.id);
    assert.ok(option);
    thread.send({
      kind: "manage",
      generation,
      key: "place",
      change: { kind: "useResources", expected: inventory.revision, choice: option.id },
    });
    await thread.until("accepted", (r) => r.key === "place");
    start();
    await ready();
    assert.equal((await menu("online")).selected, option.id);
    let first = true;
    account.usage.reply = () => {
      if (!first) return "OK";
      first = false;
      return {
        call_id: "shell",
        name: "weave_shell",
        arguments: JSON.stringify({ command: "printf via-pi > project" }),
      };
    };
    await thread.submit("go", "Test");
    const { pending } = await thread.until("state", (s) => !!s.pending);
    assert.match(JSON.stringify(thread.log), /local OS account/);
    assert.equal((await control(ipad).action({ kind: "list" })).kind, "list");
    thread.send({
      kind: "command",
      generation,
      key: "yes",
      turnId: "go",
      action: { kind: "answer", requestId: pending!, answer: { kind: "decision", allow: true } },
    });
    await thread.until("entry", (e) => e.item.kind === "turnEnded");
    const saved = await ipad.catalog(read);
    assert.ok(
      saved.kind === "tree" && saved.result.kind === "read" && atob(saved.result.data) === "via-pi",
    );
    await manage({ kind: "unregister", id: registration.id, publicKey: registration.publicKey });
    assert.equal((await menu("revoked")).source, "unavailable");
    assert.equal(f.launches, 0);
    thread.close();
  },
);

test(
  "client plans require matching platform, hardware and trust and cannot be redirected after revocation",
  options,
  async (t) => {
    const project = await fixture(t, true, true);
    const { mac, p, f } = project;
    const { registration, manage, start, ready } = await outbound(t, project);
    const { id, publicKey, arch, os, hardware } = registration;
    await p.operator("compute/authorize", f.grant);
    await manage({ kind: "register", registration });
    start();
    await ready();
    const grant = async (trustShared: boolean, computers: string[]) => {
      const key = "weave_compute_" + randomBytes(32).toString("base64url");
      const fingerprint = createHash("sha256").update(key).digest("hex");
      const result = await mac.catalog({
        kind: "compute",
        action: {
          kind: "issue",
          name: "Registered",
          fingerprint,
          project: "working",
          policy: {
            permissions: ["inspect", "logs", "run"],
            treeAccess: "write",
            computers,
            automatic: false,
            allowMetered: true,
            trustShared,
            maxSeconds: 60,
            maxConcurrent: 1,
            maxRuns: 2,
            budgetMicros: 0,
            expiresAt: Date.now() + 60000,
          },
        },
      });
      assert.equal(result.kind, "compute");
      return key;
    };
    const a = await grant(true, ["fly-sprite", id]);
    const limited = await grant(false, [id]);
    const other = await grant(true, ["fly-sprite"]);
    const send = connection(p.origin, [a, limited, other, publicKey]);
    const caps = (await send(a, { kind: "resources" })).choices.options;
    assert.equal(caps.length, 2);
    const desk = caps.find((o: { computer: string }) => o.computer === id);
    assert.equal(desk.capabilities.arch, arch);
    assert.equal(desk.online, true);
    assert.equal(desk.capabilities.trust, "local-account");
    const requirements = {
      computer: id,
      os,
      arch,
      hardware,
      tools: ["bash", "python3"],
      trust: "local-account",
    };
    const plan = { kind: "plan", requirements, command: "printf fail > project", key: "external" };
    for (const bad of [
      { os: "plan9" },
      { arch: "different" },
      { tools: ["missing"] },
      { hardware: ["missing"] },
      { trust: "private" },
      { computer: "no-such-host" },
    ])
      await send(a, { ...plan, requirements: { ...requirements, ...bad } }, true);
    await send(limited, plan, true);
    await send(other, plan, true);
    const approved = await send(a, plan);
    assert.equal(approved.placement.computer, id);
    const launch = { kind: "start", id: approved.id, approval: approved.approval };
    assert.equal((await send(a, launch)).kind, "waiting");
    await send(other, launch, true);
    await manage({ kind: "unregister", id, publicKey });
    const denied = await mac.catalog({
      kind: "compute",
      action: { ...launch, kind: "decide", allow: true },
    });
    assert.equal(denied.kind, "error");
    assert.equal(f.launches, 0);
    assert.equal(
      (await send(a, { kind: "resources" })).choices.options.some(
        (o: { computer: string }) => o.computer === id,
      ),
      false,
    );
  },
);

test(
  "conflicted Host changes survive a Worker restart and keep both is explicit even without Fly",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { mac, ipad, p, confirmed, status } = project;
    const { registration, manage, start, ready, plan, checkout } = await outbound(t, project);
    await manage({ kind: "register", registration });
    start();
    await ready();
    const jobs = control(mac);
    const { id, approval } = await plan("race", "printf computer > project; sleep 2");
    await jobs.action({ kind: "start", id, approval });
    await jobs.until(id, (r) => r.state === "running");
    const saved = await ipad.catalog(edit(confirmed, "device"));
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    const final = await jobs.until(id, (r) => r.state === "conflict");
    assert.equal(final.exitCode, 0);
    assert.equal(final.published, null);
    const pending = (await status()).pending;
    assert.ok(pending);
    await p.restart();
    await ready();
    assert.deepEqual((await status()).pending, pending);
    const rescue = await p.operator<{ folder: string; revision: number }>("compute/keep-both", pending);
    assert.equal(rescue.revision, 4);
    await jobs.until(id, (r) => r.published === rescue.revision);
    const file = await mac.catalog(read);
    assert.ok(file.kind === "tree" && file.result.kind === "read" && atob(file.result.data) === "device");
    const copy = await mac.catalog({
      kind: "tree",
      action: { kind: "read", path: rescue.folder + "/files/project" },
    });
    assert.ok(copy.kind === "tree" && copy.result.kind === "read" && atob(copy.result.data) === "computer");
    assert.equal(await readFile(join(await checkout(), "project"), "utf8"), "computer");
  },
);

test(
  "only a fresh proof of the registered key can replace a live outbound connection",
  options,
  async (t) => {
    const project = await fixture(t, true);
    const { registration, manage } = await outbound(t, project);
    const { origin, id, tools, os, arch, hardware } = registration;
    const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const point = pair.publicKey.export({ format: "jwk" });
    const publicKey = point.x! + point.y!;
    await manage({ kind: "register", registration: { ...registration, publicKey } });
    const connect = (seconds: number = 0, wrong = false, nonce = randomBytes(24).toString("base64url")) =>
      new Promise<WebSocket>((resolve, reject) => {
        const stamp = String(Math.floor(Date.now() / 1000) + seconds);
        const data = [
          "weave-computer-v1",
          origin,
          id,
          stamp,
          nonce,
          os,
          arch,
          tools.join(","),
          hardware.join(","),
          ...(wrong ? ["unrelated"] : []),
        ].join("\n");
        const ws = new WebSocket(origin.replace("http:", "ws:") + "/compute/host", {
          headers: {
            "x-weave-id": id,
            "x-weave-time": stamp,
            "x-weave-nonce": nonce,
            "x-weave-proof": sign("sha256", Buffer.from(data), pair.privateKey).toString("base64url"),
          },
        });
        ws.on("open", () => resolve(ws));
        ws.on("error", reject);
      });
    await assert.rejects(connect(-180), /403/);
    await assert.rejects(connect(0, true), /403/);
    const nonce = randomBytes(24).toString("base64url");
    const socket = await connect(0, false, nonce);
    t.after(() => socket.terminate());
    await assert.rejects(connect(0, false, nonce), /403/);
    assert.equal((await manage({ kind: "computers" })).online, true);
    const closed = new Promise((resolve) => socket.once("close", resolve));
    socket.send(JSON.stringify({ kind: "compute", action: { kind: "computers" } }));
    await closed;
    await manage({ kind: "unregister", id, publicKey });
    await assert.rejects(connect(), /403/);
  },
);
