import { checkReceipt } from "./support.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { sprite, type ExecutionReport } from "../index.ts";
import { configuration, reusableActions } from "../engine/sprites/assigned.ts";
import { sandbox, untilDone, instance } from "./support.ts";

const computer = "sprite";
const command = { computer, key: "build", program: { argv: ["printf", "%s", "a'b $x"] } };
async function fixture(t: TestContext, mode: "command" | "spend" | "unknown" | "scope") {
  const { db } = sandbox(t);
  const events: string[] = [];
  const machine = {
    name: "weave-" + crypto.randomUUID(),
    label: "owner-" + crypto.randomUUID(),
    id: crypto.randomUUID(),
    spendCents: 500,
    reusable: true,
  } as const;
  const grant = { machine, organization: "test", token: crypto.randomUUID() };
  let status = "cold",
    starts = 0;
  const base = "/v1/sprites/" + machine.name;
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, "Bearer " + grant.token);
    events.push(req.method + " " + req.url);
    if (req.method === "POST") {
      if (req.url === base + "/stop") status = "cold";
      else {
        assert.equal(req.url, base + "/start");
        status = "running";
      }
      res.end();
      return;
    }
    assert.equal(req.method, "GET");
    if (req.url === "/v1/tokens/self") {
      res.end(
        JSON.stringify({
          format: "macaroon",
          max_child_ttl: 0,
          expires_at: new Date(Date.now() + 86400000),
          caveats: [
            {
              type: "Sprites",
              body: {
                sprites: {
                  [machine.id]: mode === "scope" ? [...reusableActions, "destroy"] : reusableActions,
                },
              },
            },
          ],
        }),
      );
      return;
    }
    assert.equal(req.url, base);
    res.end(
      JSON.stringify({
        ...machine,
        organization: grant.organization,
        labels: [machine.label],
        status,
        backend: "sprites_2",
        secret_env_names: [],
        url_settings: { auth: "sprite" },
        config: { ...configuration, init: "auto" },
        spend_limit: { amount_cents: 500, month_spend_cents: mode === "spend" ? 500 : 0, reached: false },
      }),
    );
  });
  const ws = new WebSocketServer({ server });
  ws.on("connection", (sock, req) => {
    const url = new URL(req.url!, "http://localhost");
    const reconnect = url.pathname === base + "/exec/job";
    const args = url.searchParams.getAll("cmd");
    const setup = args.at(-1) === "-s";
    assert.equal(req.headers.authorization, "Bearer " + grant.token);
    assert.equal(args.includes(grant.token), false);
    if (!setup && !reconnect) {
      starts++;
      assert.equal(args.at(-1), "exec 'printf' '%s' 'a'\\''b $x'");
      if (mode === "unknown") {
        sock.terminate();
        return;
      }
    }
    if (reconnect) assert.equal(url.searchParams.get("output_offset"), "2");
    sock.send(JSON.stringify({ type: "session_info", tty: false, session_id: setup ? "prep" : "job" }));
    let body = "";
    sock.on("message", (v: Buffer) => {
      if (v[0] === 0) {
        body += v.subarray(1).toString();
        return;
      }
      assert.equal(v[0], 4);
      if (setup) {
        sock.send(Buffer.from("\x01" + (body.includes("WEAVE_REMOVE") ? "weave-clean\n" : "weave-ready\n")));
        sock.send(Buffer.from([3, 0]));
      } else if (!reconnect) {
        sock.send(Buffer.from("\x01ok"));
        sock.close();
      } else {
        sock.send(Buffer.from("\x02!"));
        sock.send(Buffer.from([3, 7]));
      }
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const local = "127.0.0.1:" + addr.port;
  const original = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => {
    assert.equal(new URL(url).origin, "https://api.sprites.dev");
    return original("http://" + local + new URL(url).pathname, init);
  });
  t.after(() => {
    for (const c of ws.clients) c.terminate();
    ws.close();
    server.closeAllConnections();
    server.close();
  });
  const open = () =>
    instance(
      sprite({
        id: computer,
        grant,
        db: db("slot"),
        online: () => true,
        connect: (url, o) => {
          assert.equal(new URL(url).origin, "wss://api.sprites.dev");
          return new WebSocket(url.replace("wss://api.sprites.dev", "ws://" + local), o);
        },
      }),
      db("session"),
    );
  return { open, events, state: () => ({ starts, status }) };
}
for (const mode of ["command", "spend", "unknown", "scope"] as const)
  test("assigned Sprite · " + mode, async (t) => {
    const { open, events, state } = await fixture(t, mode);
    let c = open();
    t.after(() => c.close());
    assert.equal(c.inspect(computer).price.monthlyLimitMicros, 5e6);
    assert.equal(c.list().length, 1);
    assert.equal(events.length, 0);
    await assert.rejects(c.exec({ ...command, work: { kind: "directory", reference: "unavailable" } }));
    const {
      info: { id },
    } = await c.exec(command);
    const result = await untilDone(c, id);
    if (mode === "command") {
      assert.equal(result.info.exitCode, 7, JSON.stringify(result));
      const logs = (await c.request({ kind: "output", id })) as ExecutionReport;
      assert.equal(logs.output.map((f) => Buffer.from(f.data, "base64")).join(""), "ok!");
      await c.tick();
      assert.deepEqual(state(), { starts: 1, status: "cold" });
    } else if (mode === "unknown") assert.equal(result.info.state, "unknown");
    else {
      assert.equal(result.info.exitCode, null);
      assert.deepEqual(state(), { starts: 0, status: "cold" });
    }
    await c.close();
    c = open();
    assert.equal((await c.exec(command)).info.id, id);
    if (mode === "command") await checkReceipt(c, command, id);
    assert.equal(state().starts, mode === "spend" || mode === "scope" ? 0 : 1);
    assert.equal(
      events.some((e) => e.startsWith("DELETE")),
      false,
    );
  });
