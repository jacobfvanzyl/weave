// Exercise the deployed bundle while intercepting every upstream request.
// No vendor login, remote machine, external storage or model service.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join, basename } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";
import { replicaBinary } from "../../../compute/engine/sprites/stream.ts";
import { verifier } from "../../../compute/engine/sprites/directory.ts";
import { nativeReplica } from "./replica.ts";
import { tmpdir } from "node:os";
import { Response, WebSocketPair } from "miniflare";
import { simulatedAccount } from "./subscription.ts";
import {
  controlTask,
  supervisor,
  actions,
  configuration,
  endpoint,
  version,
  allowance,
  reusableActions,
  monthlyCents,
  type Assignment,
} from "../../../compute/engine/sprites/assigned.ts";
import { privateTree, bootstrap } from "./private.ts";
import { pair } from "./client.ts";

export const command = "echo result > project && exit 7";
export const backgroundCommand = "echo ready && echo warning >&2 && sleep 30";
export const encoded = (text: string) => Buffer.from(text).toString("base64");
export const edit = (revisionId: string, text: string) => ({
  kind: "tree" as const,
  action: {
    kind: "write" as const,
    expected: revisionId,
    data: encoded(text),
    path: "project",
    key: randomUUID(),
  },
});
export const read = { kind: "tree" as const, action: { kind: "read" as const, path: "project" } };
export function connection(origin: string, secrets: string[]) {
  return async (key: string, action: unknown, blocked = false) => {
    const r = await fetch(origin + "/test-grant", {
      method: "POST",
      headers: { Authorization: "Bearer " + key },
      body: JSON.stringify(action),
    });
    if (blocked) {
      assert.equal(r.status, 403);
      return;
    }
    assert.equal(r.status, 200);
    const body = await r.text();
    for (const secret of secrets) assert.equal(body.includes(secret), false);
    return JSON.parse(body);
  };
}

export async function fixture(
  t: TestContext,
  reusable = false,
  external = false,
  mcp = false,
  configure?: Parameters<typeof privateTree>[1],
) {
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
    verifyDirectory: undefined as undefined | ((ref: string, data: Buffer) => Buffer | null),
    cleaned: [] as string[],
    setupFault: "" as "" | "lost" | "missing" | "reject" | "disconnected" | "handshake",
    setupScripts: [] as string[],
    loseClean: false,
    failClean: false,
    loseStop: false,
    last: null as null | number,
    launches: 0,
    tasks: new Map<string, { code?: number; stop?: () => void }>(),
    loseExitProof: false,
    transfers: [] as { kind: string; entries: number; bytes: number }[],
    refuseLaunch: false,
    streamCommand: "",
    terminal: [] as string[],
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
    if (mcp) c.env!.COMPUTE_MCP = { type: "text", value: "enabled" };
    if (external) {
      // The shipped Worker rejects raw Compute credentials. Only this
      // loopback harness binds a transport to the private Dispatcher RPC.
      const modules = c.manifest!.modules;
      modules["production.mjs"] = modules["pilot.mjs"];
      modules["pilot.mjs"] = {
        type: "esm",
        contents: `
          import worker from "./production.mjs";
          export { Authority, Compute, Dispatcher, Tree, ModelGrant } from "./production.mjs";
          export default {
            async fetch(request,env,ctx){
              if(new URL(request.url).pathname!=="/test-grant")return worker.fetch(request,env,ctx);
              try{
                const dispatcher=env.DISPATCHERS.getByName("personal");
                return Response.json(await dispatcher.externalCompute(
                  request.headers.get("authorization"),await request.json()));
              }catch{return new Response(null,{status:403})}
            }
          };`,
      };
    }
    configure?.(c, dev);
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
          if (req.method === "POST" && url.pathname === path + "/exec/job-1/kill") {
            assert.deepEqual(await req.json(), { signal: "TERM" });
            f.events.push("signal");
            f.release();
            return new Response("signaled");
          }
          if (req.method === "POST" && url.pathname === path + "/stop") {
            assert.deepEqual(await req.json(), { cold: true });
            assert.ok(
              [...f.tasks.values()].every((v) => v.code !== undefined),
              "A command was still live during a cold stop",
            );
            f.events.push("stop");
            f.phase = "cold";
            if (f.loseStop) {
              f.loseStop = false;
              return new Response(null, { status: 502 });
            }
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
            if (argv.at(-3) === supervisor && argv.at(-2) !== "run") {
              const [client, server] = Object.values(new WebSocketPair());
              const action = argv.at(-2)!;
              const id = argv.at(-1)!;
              assert.ok(action === "verify" || action === "TERM" || action === "KILL");
              assert.deepEqual(argv, controlTask(id, action));
              const r = f.tasks.get(id);
              assert.ok(r);
              server.accept();
              server.addEventListener("message", () => {
                if (action === "verify") {
                  if (f.loseExitProof || r.code === undefined) {
                    server.send(Buffer.from([3, 1]));
                    return;
                  }
                  server.send(Buffer.from("\x01stopped " + r.code + "\n"));
                } else {
                  f.events.push("signal");
                  r.stop?.();
                  server.send(Buffer.from("\x01requested\n"));
                }
                server.send(Buffer.from([3, 0]));
              });
              server.send(JSON.stringify({ type: "session_info", session_id: "receipt", tty: false }));
              return new Response(null, { status: 101, webSocket: client });
            }
            if (argv.at(-2) === "/usr/local/libexec/compute-directory" && f.verifyDirectory) {
              const ref = argv.at(-1)!;
              assert.deepEqual(argv, verifier(ref));
              assert.equal(url.searchParams.get("dir"), "/var/tmp");
              assert.equal(url.searchParams.get("path"), "/usr/bin/sudo");
              const [client, server] = Object.values(new WebSocketPair());
              server.accept();
              const chunks: Buffer[] = [];
              server.addEventListener("message", (e) => {
                try {
                  const b = Buffer.from(e.data as ArrayBuffer);
                  if (!b[0]) {
                    chunks.push(b.subarray(1));
                    return;
                  }
                  assert.deepEqual(b, Buffer.from([4]));
                  const result = f.verifyDirectory!(ref, Buffer.concat(chunks));
                  if (result === null) return server.close(1011);
                  for (let n = 0; n < result.length; n += 32768)
                    server.send(Buffer.concat([Buffer.from([1]), result.subarray(n, n + 32768)]));
                  server.send(Buffer.from([3, 0]));
                } catch (error) {
                  if (process.env.WEAVE_TEST_HELPER_TRACE === "1") console.error(error);
                  f.bad.push("verifier");
                  server.close(1011);
                }
              });
              server.send(JSON.stringify({ type: "session_info", session_id: "verifier-1", tty: false }));
              return new Response(null, { status: 101, webSocket: client });
            }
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
            if (f.refuseLaunch && argv.at(-1) !== "-s" && argv.at(-2) !== replicaBinary) {
              f.events.push("refused");
              return new Response(null, { status: 431 });
            }
            const [client, server] = Object.values(new WebSocketPair());
            server.accept();
            const task: { code?: number; stop?: () => void } = {};
            if (reusable && argv.at(-1) !== "-s" && argv.at(-2) !== replicaBinary) {
              const offset = argv.indexOf(supervisor);
              assert.ok(offset > 0);
              assert.equal(argv[offset + 1], "run");
              const key = argv[offset + 2];
              assert.match(key, /^[a-f0-9-]{36}$/);
              assert.ok(!f.tasks.has(key));
              f.tasks.set(key, task);
              const send = server.send.bind(server);
              server.send = (body) => {
                if (typeof body === "string") {
                  const v = JSON.parse(body);
                  if (v.type === "exit") task.code = v.exit_code;
                } else {
                  const frame = Buffer.from(body as ArrayBuffer);
                  if (frame[0] === 3) task.code = frame[1];
                }
                send(body);
              };
            }
            if (argv.at(-2) === replicaBinary && argv.at(-1) === "replica") {
              assert.ok(reusable);
              await f.beforeTransfer();
              let opening = true;
              let remaining = 0;
              let header: Buffer | undefined;
              let at = 0;
              let bytes = 0;
              const peer = nativeReplica(
                disk,
                (bytes) => {
                  if (server.readyState === 1) server.send(new Uint8Array(bytes));
                },
                (frame) => {
                  // Keep header counts only. A command can split one
                  // transfer across many 64 KiB stdin frames.
                  if (frame[0] !== 0 || (opening && frame[1] !== 0)) return;
                  let offset = 1;
                  if (!remaining) {
                    const length = frame.readUInt32BE(1);
                    bytes = frame.readUInt32BE(5);
                    assert.ok(length > 0 && length <= 1 << 20 && bytes <= 4 << 20);
                    header = Buffer.alloc(length);
                    at = 0;
                    remaining = length + bytes;
                    offset += 8;
                  }
                  remaining -= frame.length - offset;
                  assert.ok(remaining >= 0);
                  if (!header) return;
                  at += frame.copy(header, at, offset);
                  if (at < header.length) return;
                  const value = JSON.parse(header.toString());
                  header = undefined;
                  if (opening) {
                    assert.equal(value.kind, "open");
                    assert.ok(["capture", "install"].includes(value.mode));
                    f.events.push(value.mode);
                    opening = false;
                  }
                  const entries = (value.files?.length ?? 0) + (value.remove?.length ?? 0);
                  f.transfers.push({ kind: value.kind, entries, bytes });
                },
              );
              server.addEventListener("message", (e) => peer.send(Buffer.from(e.data as ArrayBuffer)));
              server.addEventListener("close", () => peer.end());
              server.send(JSON.stringify({ type: "session_info", session_id: "replica-1", tty: false }));
              return new Response(null, { status: 101, webSocket: client });
            }
            if (argv.at(-1) === backgroundCommand) {
              f.events.push("launch");
              f.launches++;
              task.stop = f.release = () => server.send(Buffer.from([3, 143]));
              server.send(JSON.stringify({ type: "session_info", session_id: "job-1", tty: false }));
              server.send(Buffer.from("\x01ready\n"));
              server.send(Buffer.from("\x02warning\n"));
              return new Response(null, { status: 101, webSocket: client });
            }
            if (url.searchParams.get("tty") === "true") {
              if (argv.at(-1) === "bash -i") assert.deepEqual(argv.slice(-3), ["/bin/bash", "-c", "bash -i"]);
              else assert.deepEqual(argv.slice(-4), ["/bin/bash", "--noprofile", "--norc", "-i"]);
              f.events.push("launch");
              f.launches++;
              task.stop = f.release = () => server.send(JSON.stringify({ type: "exit", exit_code: 0 }));
              server.addEventListener("message", ({ data }) => {
                if (typeof data === "string") {
                  const { type, cols, rows } = JSON.parse(data);
                  if (type !== "resize") f.bad.push("unexpected control");
                  f.terminal.push("resize " + cols + "x" + rows);
                } else {
                  const line = Buffer.from(data);
                  f.terminal.push(line.toString());
                  server.send(line);
                }
              });
              server.send(JSON.stringify({ type: "session_info", session_id: "tty-1", tty: true }));
              server.send(Buffer.from("weave $ "));
              return new Response(null, { status: 101, webSocket: client });
            }
            if (argv.at(-1) === "-s" && f.setupFault === "handshake") {
              f.setupFault = "";
              server.close(1011);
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
                    const match = /<<'WEAVE_COPY'\n([A-Za-z0-9+/=]+)\nWEAVE_COPY/.exec(script);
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
                    const removal = script.match(
                      /^\/usr\/local\/libexec\/weave-runtime clean (weave-env-[a-f0-9-]{36})$/m,
                    );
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
                    f.setupScripts.push(script);
                    if (
                      f.setupFault === "lost" ||
                      f.setupFault === "missing" ||
                      f.setupFault === "disconnected"
                    ) {
                      if (f.setupFault !== "disconnected")
                        f.setupFault = f.setupFault === "missing" ? "reject" : "";
                      server.close(1011);
                      return;
                    }
                    if (f.setupFault === "reject") {
                      f.setupFault = "";
                      server.send(Buffer.from([3, 1]));
                      return;
                    }
                    send("weave-ready\n");
                  }
                  server.send(Buffer.from([3, 0]));
                } else if (f.streamCommand) {
                  assert.ok(req.url.length < 4096);
                  assert.match(argv.at(-1)!, /read -r -d/);
                  assert.deepEqual(chunks, [Buffer.from(f.streamCommand + "\0")]);
                  f.events.push("launch");
                  f.launches++;
                  send("streamed\n");
                  server.send(Buffer.from([3, 0]));
                } else if (argv.at(-1) === "uname -sm") {
                  assert.match(argv[argv.indexOf("-C") + 1], /^\/var\/tmp\/weave-work-[a-f0-9-]{36}$/);
                  f.events.push("launch");
                  f.launches++;
                  send("Linux x86_64\n");
                  server.send(Buffer.from([3, 0]));
                } else {
                  assert.equal(argv.at(-1), command);
                  if (reusable) {
                    const folder = argv[argv.indexOf("-C") + 1];
                    if (f.verifyDirectory) assert.match(folder, /^\/var\/tmp\/compute-[a-f0-9]{64}\/work$/);
                    else assert.match(folder, /^\/var\/tmp\/weave-work-[a-f0-9-]{36}$/);
                    const work = f.verifyDirectory
                      ? join(disk, basename(folder.slice(0, -5)), "work")
                      : join(disk, basename(folder));
                    if (f.work) assert.equal(f.work, work);
                    f.work = work;
                    assert.equal(readFileSync(join(work, "project"), "utf8"), f.source);
                    writeFileSync(join(work, "project"), "result\n");
                    f.run(work);
                  }
                  f.events.push("launch");
                  f.launches++;
                  send("done");
                  task.stop = f.release = () => server.send(Buffer.from([3, 7]));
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
