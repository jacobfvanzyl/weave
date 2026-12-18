// Miniflare intercepts every HTTP request and WebSocket upgrade. Only
// fixed fixtures execute locally. Never run arbitrary model or Worker input.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { Response, WebSocketPair, type WebSocket } from "miniflare";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { helper } from "../transfer.ts";
import { withTree } from "./tree.ts";

export const command =
  "cat notes; printf 'from the command\\n' >src/result; printf 'a secret\\n' >.env; echo warning >&2; exit 7";
export const clean = "cat src/main.txt; echo complete >result";
const wait = "sleep 45";

export async function sprites(t: TestContext, pool = "30", perRun = "10") {
  const provisioner = randomBytes(32).toString("base64url");
  const allowance = { type: "text", value: pool } as const;
  const token = randomBytes(32).toString("base64url");
  const root = mkdtempSync(join(tmpdir(), "weave-fly-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = {
    limits: [] as number[],
    spendFault: "" as
      "" | "denied" | "lost" | "higher" | "reached" | "over" | "wrongVM" | "drift" | "unsupported",
    creates: 0,
    deletes: 0,
    installs: 0,
    captures: 0,
    starts: 0,
    resumes: 0,
    calls: 0,
    failures: [] as unknown[],
    commands: [] as string[],
    signals: [] as string[],
    refuse: false,
    loseLaunch: false,
    loseDelete: false,
    hang: false,
    failTransfer: false,
  };
  let machine:
    | {
        name: string;
        id: string;
        organization: string;
        status: string;
        backend: string;
        spend_limit?: { amount_cents: number; reached: boolean; month_spend_cents: number };
      }
    | undefined;
  let dir = "",
    current: WebSocket | undefined;
  function output(ws: WebSocket, data: Uint8Array, stream = 1) {
    if (data.length) ws.send(Buffer.concat([Buffer.from([stream]), data]));
  }
  function bootstrap(ws: WebSocket, stdin: string) {
    assert.ok(!stdin.includes(token));
    if (stdin.includes("WEAVE_COPY")) {
      const match = stdin.match(/transfer\(\*json\.loads\(decode\('([A-Za-z0-9+/=]+)'\)\)\)/);
      assert.ok(match);
      const data = JSON.parse(Buffer.from(match[1], "base64").toString());
      assert.match(data[0], /^\/var\/tmp\/weave-work-[a-f0-9-]{36}$/);
      if (data[2] !== null) {
        state.installs++;
        if (state.failTransfer) {
          ws.send(Buffer.from([3, 1]));
          return;
        }
        dir = join(root, data[0].split("/").at(-1));
      } else {
        state.captures++;
        assert.equal(dir, join(root, data[0].split("/").at(-1)));
      }
      data[0] = dir;
      const run = spawnSync("python3", ["-IS", "-"], {
        cwd: root,
        env: { PATH: "/usr/bin:/bin" },
        maxBuffer: 2 * 1024 * 1024,
        input:
          helper +
          "transfer(*json.loads(decode('" +
          Buffer.from(JSON.stringify(data)).toString("base64") +
          "')))\n",
      });
      assert.equal(run.status, 0, run.stderr.toString());
      output(ws, run.stdout);
    } else {
      assert.match(stdin, /weave-ready/);
      output(ws, Buffer.from("weave-ready\n"));
    }
    ws.send(Buffer.from([3, 0]));
  }
  const finish = (exit = 0) => current?.send(Buffer.from([3, exit]));
  function upgrade(url: URL, resume: boolean) {
    const [client, server] = Object.values(new WebSocketPair());
    const setup = url.searchParams.get("dir") === "/var/tmp";
    const chunks: Buffer[] = [];
    const argv = url.searchParams.getAll("cmd");
    const program = argv.at(-1);
    assert.ok(!url.toString().includes(token));
    server.accept();
    if (!setup) {
      current = server;
      if (resume) {
        assert.equal(argv.length, 0);
        assert.equal(url.searchParams.get("output_offset"), "8");
        state.resumes++;
      } else {
        assert.ok(program);
        assert.ok(argv.includes("-i"));
        assert.match(url.searchParams.get("dir") ?? "", /^\/var\/tmp\/weave-work-/);
        state.commands.push(program);
      }
    }
    server.addEventListener("message", (e) => {
      try {
        const bytes = typeof e.data === "string" ? Buffer.from(e.data) : Buffer.from(new Uint8Array(e.data));
        if (bytes[0] === 0) {
          chunks.push(bytes.subarray(1));
          return;
        }
        assert.deepEqual(bytes, Buffer.from([4]));
        if (setup) bootstrap(server, Buffer.concat(chunks).toString());
        else if (resume || program === wait || state.hang) {
          if (!resume) {
            output(server, Buffer.from("started\n"));
            writeFileSync(join(dir, "saved"), "before cancellation\n");
          }
        } else {
          assert.ok(program === command || program === clean);
          const run = spawnSync(
            "/bin/bash",
            ["--noprofile", "--norc", "-c", program === command ? command : clean],
            { cwd: dir, env: { PATH: "/usr/bin:/bin" } },
          );
          assert.ok(run.status != null);
          output(server, run.stdout);
          output(server, run.stderr, 2);
          finish(run.status);
        }
      } catch (error) {
        state.failures.push(error);
        server.close(1011, "invalid fixture");
      }
    });
    if (!setup && state.loseLaunch) server.close(1011, "lost");
    else server.send(JSON.stringify({ type: "session_info", session_id: "abc123", tty: false }));
    return new Response(null, { status: 101, webSocket: client });
  }
  const options = await withTree(t, undefined, (c, dev) => {
    c.env!.SPRITES_TEST_LIMIT_TOKEN = { type: "text", value: provisioner };
    c.env!.SPRITES_TEST_POOL_CENTS = allowance;
    c.env!.SPRITES_TEST_LIMIT_CENTS = { type: "text", value: perRun };
    c.env!.SPRITES_TEST_PORT = { type: "text", value: "39542" };
    c.env!.SPRITES_TEST_TOKEN = { type: "text", value: token };
    c.env!.COMPUTE = { type: "durable-object", worker: c.name, exportName: "Compute" };
    c.exports!.Compute = { type: "durable-object", storage: "sqlite" };
    const prior = dev.outboundService;
    if (prior?.type !== "fetcher") throw Error("No fake model");
    dev.outboundService = {
      type: "fetcher",
      async handler(req, ctx) {
        const url = new URL(req.url);
        if (url.origin !== "http://127.0.0.1:39542") {
          if ([token, provisioner].some((t) => req.headers.get("authorization")?.includes(t)))
            throw Error("Secret escaped the broker");
          return prior.handler(req, ctx);
        }
        state.calls++;
        try {
          assert.equal(
            req.headers.get("authorization"),
            "Bearer " + (req.method === "PUT" ? provisioner : token),
          );
          assert.equal(req.headers.get("sprites-api-version"), "2026-12-01");
          const path = "/v1/sprites/" + machine?.name;
          if (req.method === "POST" && url.pathname === "/v1/sprites") {
            const data = (await req.json()) as {
              name: string;
              start: boolean;
              config: { max_cpus: number };
              url_settings: { auth: string };
            };
            state.creates++;
            assert.equal(data.start, false);
            assert.equal(data.url_settings.auth, "sprite");
            assert.equal(data.config.max_cpus, 1);
            if (state.refuse) return new Response(token, { status: 403 });
            if (machine) return new Response(token, { status: 409 });
            machine = {
              ...data,
              id: crypto.randomUUID(),
              organization: "local",
              status: "cold",
              backend: state.spendFault === "unsupported" ? "sprites_1" : "sprites_2",
            };
            return Response.json(machine);
          }
          if (!machine) return new Response(null, { status: 404 });
          if (req.method === "PUT" && url.pathname === path) {
            assert.equal(machine.status, "cold");
            assert.equal(machine.spend_limit, undefined);
            const cents = Number(perRun);
            assert.deepEqual(await req.json(), { spend_limit: { amount_cents: cents } });
            state.limits.push(cents);
            if (state.spendFault === "denied") return new Response(provisioner, { status: 403 });
            machine.spend_limit = {
              amount_cents: state.spendFault === "higher" ? cents + 1 : cents,
              reached: state.spendFault === "reached",
              month_spend_cents: state.spendFault === "over" ? cents : 0,
            };
            if (state.spendFault === "lost") return new Response(null, { status: 502 });
            if (state.spendFault === "wrongVM") return Response.json({ ...machine, id: "other" });
            return Response.json(machine);
          }
          if (req.method === "GET" && url.pathname === path) {
            if (state.spendFault === "drift" && machine.spend_limit) machine.spend_limit.amount_cents++;
            return Response.json(machine);
          }
          if (req.method === "DELETE" && url.pathname === path) {
            state.deletes++;
            machine = undefined;
            return new Response(null, { status: state.loseDelete ? 502 : 204 });
          }
          if (req.method === "POST" && url.pathname === path + "/start") {
            assert.equal(machine.spend_limit?.amount_cents, Number(perRun));
            assert.equal(machine.spend_limit?.reached, false);
            state.starts++;
            machine.status = "running";
            return new Response('{"type":"vm"}\n');
          }
          if (req.method === "POST" && url.pathname === path + "/exec/abc123/kill") {
            state.signals.push(((await req.json()) as { signal: string }).signal);
            finish(143);
            return Response.json({});
          }
          if (
            req.headers.get("upgrade") === "websocket" &&
            (url.pathname === path + "/exec" || url.pathname === path + "/exec/abc123")
          ) {
            return upgrade(url, url.pathname.endsWith("abc123"));
          }
          throw Error("Unknown fixture request");
        } catch (e) {
          state.failures.push(e);
          return new Response(null, { status: 400 });
        }
      },
    };
  });
  return {
    ...options,
    state,
    finish,
    token,
    provisioner,
    setPool(value: string) {
      Object.assign(allowance, { value });
    },
  };
}
