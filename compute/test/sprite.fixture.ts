import type { Channel } from "../adapters/channel.ts";
import { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import WebSocket, { WebSocketServer } from "ws";
import { sprite, Compute, type Workspace } from "../index.ts";
import { configuration, reusableActions } from "../engine/sprites/assigned.ts";
import { sandbox } from "./support.ts";

export const computer = "sprite";
export const command = { computer, key: "build", program: { argv: ["printf", "%s", "a'b $x"] } };
export type Attachment = {
  workspace: Workspace;
  register(channel: Channel, ownership: { uid: number; gid: number }): void;
  exchange(ref: string, data: Buffer): Promise<Buffer>;
  run(ref: string): void;
};
export async function fixture(
  t: TestContext,
  mode: "command" | "spend" | "unknown" | "scope",
  attachment?: Attachment,
) {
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
    if (args.includes("/usr/local/libexec/compute-directory")) {
      assert.equal(status, "running");
      const ref = args.at(-1)!;
      assert.match(ref, /^[a-f0-9]{64}$/);
      sock.send(JSON.stringify({ type: "session_info", tty: false, session_id: "helper" }));
      const bytes: Buffer[] = [];
      sock.on("message", (v: Buffer) => {
        if (v[0] === 0) {
          bytes.push(v.subarray(1));
          return;
        }
        assert.equal(v[0], 4);
        assert.ok(attachment);
        void attachment.exchange(ref, Buffer.concat(bytes)).then(
          (b) => {
            for (let i = 0; i < b.length; i += 65536)
              sock.send(Buffer.concat([Buffer.from([1]), b.subarray(i, i + 65536)]));
            sock.send(Buffer.from([3, 0]));
          },
          () => sock.send(Buffer.from([3, 1])),
        );
      });
      return;
    }
    if (!setup && !reconnect) {
      if (attachment) {
        const d = args.find((s) => s.startsWith("/var/tmp/compute-"))!;
        assert.match(d, /^\/var\/tmp\/compute-[a-f0-9]{64}\/work$/);
        assert.ok(args.includes("--reuid=23456"));
        attachment.run(d.slice(17, -5));
      }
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
    new Compute({
      db: db("session"),
      authorize: () => true,
      pollMs: 0,
      workspace: attachment?.workspace,
      computers: [
        sprite({
          registerDirectory: attachment?.register,
          id: computer,
          grant,
          db: db("slot"),
          online: () => true,
          connect: (url, o) => {
            assert.equal(new URL(url).origin, "wss://api.sprites.dev");
            return new WebSocket(url.replace("wss://api.sprites.dev", "ws://" + local), o);
          },
        }),
      ],
    });
  return { open, events, state: () => ({ starts, status }) };
}
