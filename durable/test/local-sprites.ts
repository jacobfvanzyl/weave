import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocketServer, type WebSocket } from "ws";
import { PublicationConflict, type Execution } from "../../compute/contract/index.ts";
import { SpritesProvider } from "../../compute/engine/sprites/index.ts";
import { resolveEnvironment } from "../../compute/engine/environment.ts";

const plain = resolveEnvironment({ tree: "a", environment: { id: "base", version: "1" } });
export const request: Execution = {
  key: "turn/call",
  computer: "linux",
  environment: plain.environment,
  tree: "a",
  directory: "my dir",
  revision: 3,
  profile: {
    id: "small",
    trust: "private",
    maxCpus: 2,
    maxMemoryMiB: 3072,
    requires: { os: "linux", tools: ["bash"] },
  },
  program: { mode: "command", command: "echo 'a & b'" },
};
const { computer, profile, tree, revision } = request;
export async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await delay(10);
  }
  assert.fail("Timed out waiting for local provider");
}

// Real HTTP and WebSocket frames, no command interpreter, external network or account.
export async function localSprites(t: TestContext, maxRuntimeMs = 60000, plan = plain, id = computer) {
  const dir = mkdtempSync(join(tmpdir(), "weave-sprites-"));
  const file = join(dir, "provider.sqlite");
  let db = new DatabaseSync(file);
  const token = "only-a-local-test-token";
  const state = {
    revision,
    publications: 0,
    creates: 0,
    deletes: 0,
    starts: 0,
    failStart: false,
    collision: false,
    loseCreate: false,
    loseDelete: false,
    loseHandshake: false,
    expired: false,
    conflict: false,
    preparations: [] as { url: URL; stdin: string }[],
    setup: "ok" as "ok" | "drop" | "incomplete" | "failed" | "replaced" | "hang",
    sprite: null as null | { id: string; name: string; status: string; config: Record<string, unknown> },
    exec: [] as URL[],
    resume: [] as URL[],
    signals: [] as string[],
    input: [] as (string | Buffer)[],
    socket: null as WebSocket | null,
  };
  function verify(headers: Record<string, unknown>) {
    assert.equal(headers.authorization, "Bearer " + token);
    assert.equal(headers["sprites-api-version"], "2026-12-01");
  }
  const server = createServer(async (req, res) => {
    verify(req.headers);
    let body = "";
    for await (const data of req) body += data;
    const path = "/v1/sprites/" + state.sprite?.name;
    if (req.method === "POST" && req.url === "/v1/sprites") {
      state.creates++;
      if (state.collision) return res.writeHead(409).end(token);
      const payload = JSON.parse(body);
      assert.equal(payload.start, false);
      assert.deepEqual(payload.url_settings, { auth: "sprite" });
      state.sprite = { ...payload, id: "private-sprite", organization: "local", status: "cold" };
      if (state.loseCreate) return res.destroy();
      return res.end(JSON.stringify(state.sprite));
    }
    if (!state.sprite) return res.writeHead(404).end();
    if (req.method === "GET" && req.url === path) return res.end(JSON.stringify(state.sprite));
    if (req.method === "DELETE" && req.url === path) {
      state.deletes++;
      state.sprite = null;
      if (state.loseDelete) return res.destroy();
      return res.writeHead(204).end();
    }
    if (req.method === "POST" && req.url === path + "/start") {
      state.starts++;
      if (state.failStart) return res.writeHead(503).end(token);
      state.sprite.status = "running";
      return res.end('{"type":"sprite_status"}\n{"type":"vm"}\n');
    }
    if (req.method === "POST" && req.url === path + "/exec/abc123/kill") {
      state.signals.push(JSON.parse(body).signal);
      return res.end("{}");
    }
    assert.fail("Unexpected HTTP request");
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    verify(req.headers);
    const url = new URL(req.url!, "http://localhost");
    const path = "/v1/sprites/" + state.sprite?.name + "/exec";
    if (url.pathname === path && url.searchParams.get("dir") === "/var/tmp") {
      return sockets.handleUpgrade(req, socket, head, (ws) => {
        let stdin = "";
        ws.on("message", (data: Buffer, binary) => {
          assert.ok(binary);
          if (data[0] === 0) {
            stdin += data.subarray(1).toString();
            return;
          }
          assert.deepEqual(data, Buffer.from([4]));
          state.preparations.push({ url, stdin });
          if (state.setup === "hang") return;
          if (state.setup === "drop") return ws.terminate();
          if (state.setup === "replaced") state.sprite!.id = "different-owner";
          if (state.setup !== "incomplete") {
            ws.send(Buffer.from("\x01weave-"));
            ws.send(Buffer.from("\x01ready\n"));
          }
          ws.send(Buffer.from([3, state.setup === "failed" ? 7 : 0]));
        });
        ws.send(JSON.stringify({ type: "session_info", session_id: "private-setup", tty: false }));
      });
    }
    if (url.pathname === path) state.exec.push(url);
    else {
      assert.equal(url.pathname, path + "/abc123");
      state.resume.push(url);
      if (state.expired) return socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    }
    sockets.handleUpgrade(req, socket, head, (ws) => {
      state.socket = ws;
      if (state.loseHandshake) return ws.terminate();
      ws.on("message", (data, binary) => state.input.push(binary ? (data as Buffer) : data.toString()));
      ws.send(
        JSON.stringify({
          type: "session_info",
          session_id: "abc123",
          tty: state.exec.at(-1)?.searchParams.get("tty") === "true",
        }),
      );
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const access = { endpoint: { loopbackPort: address.port }, token, organization: "local" };
  function connect() {
    return new SpritesProvider({
      db,
      access,
      maxRuntimeMs,
      plan,
      placement: {
        computer: {
          id,
          capabilities: { os: "linux", arch: "amd64", tools: ["bash"] },
          lifetime: "managed",
        },
        environment: plan.environment,
        tree,
        profile,
      },
      replica: {
        revision: () => state.revision,
        checkpoint(name, base, _process, final) {
          assert.equal(name, tree);
          if (state.conflict || base !== state.revision) throw new PublicationConflict();
          if (!final) return base;
          state.publications++;
          return ++state.revision;
        },
      },
    });
  }
  let provider = connect();
  t.after(async () => {
    await provider.close();
    for (const ws of sockets.clients) ws.terminate();
    sockets.close();
    server.close();
    server.closeAllConnections();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    provider,
    state,
    get db() {
      return db;
    },
    async restart() {
      await provider.close();
      db.close();
      db = new DatabaseSync(file);
      provider = connect();
      return provider;
    },
  };
}
