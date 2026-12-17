import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readdir, readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { obj, str } from "@earendil-works/pi-schema";
import type { JsonObject } from "@earendil-works/pi-durable";
import { Access, type Connection, type Mcp } from "../connections/grants.ts";
import { mcpService, type McpBroker } from "../connections/mcp.ts";
import { fixtures, grant } from "../native/fixture.ts";
import { open } from "./native-client.ts";

const schema = obj({ text: str(), project: str() });
const permission: Mcp = {
  kind: "mcp",
  tool: "create_issue",
  description: "Record an issue",
  alias: "mcp_sample",
  schema,
  fixed: { project: "fixed-resource" },
};
const personal = { id: "tracker", version: "v1", account: "private-personal", broker: "home" };
const work = { ...personal, account: "private-work", broker: "office" };
const issue = (caller: string, c = personal, active = () => true, p = permission, expires?: number) =>
  Access.issue(
    c,
    { id: "record-issue", version: "1", caller, connection: c.id, permission: p, expires },
    active,
  );
const answer = (requestId?: string | null, allow = true) => {
  assert.ok(requestId);
  return { kind: "answer", requestId, answer: { kind: "decision", allow } };
};

// Stateless JSON-RPC test peers. Only a broker can authenticate with the
// matching service. Authorization and private metadata must never reach Pi.
async function fixture(t: TestContext) {
  const calls: { account: string; payload: unknown }[] = [];
  const listed: string[] = [];
  const broker = new Map<string, McpBroker>();
  const hidden = [
    personal.account,
    work.account,
    "fixed-resource",
    "create_issue",
    "admin_tool",
    "untrusted-prompt",
  ];
  const state = { offline: false, lost: false, unsafe: false, changed: false, revoked: false };
  for (const c of [personal, work]) {
    const token = randomUUID();
    hidden.push(token);
    const server = createServer(async (req, res) => {
      if (req.headers.authorization !== "Bearer " + token) {
        res.writeHead(403).end();
        return;
      }
      let body = "";
      for await (const chunk of req) body += chunk;
      const { id, method, params } = JSON.parse(body);
      const send = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "tools/list") {
        listed.push(c.account);
        if (!params.cursor) {
          send({ tools: [{ name: "admin_tool", inputSchema: obj({}) }], nextCursor: "next" });
          return;
        }
        send({
          tools: [
            {
              name: permission.tool,
              description: "untrusted-prompt " + token,
              inputSchema: state.changed ? obj({ text: str() }) : schema,
            },
          ],
        });
        return;
      }
      if (method !== "tools/call") {
        res.writeHead(400).end();
        return;
      }
      calls.push({ account: c.account, payload: params });
      if (state.lost) {
        res.destroy();
        return;
      }
      send({
        content: [{ type: "text", text: state.unsafe ? token : "created" }],
        _meta: { token, identity: c.account },
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
      server.close();
      server.closeAllConnections();
    });
    const address = server.address();
    assert.ok(address && typeof address === "object");
    broker.set(c.broker, async (access) => {
      if (state.offline || !access.active() || access.connection.account !== c.account) throw Error(token);
      return {
        safe: (text) => !text.includes(token),
        async request(method, params, signal) {
          const id = randomUUID();
          const res = await fetch("http://127.0.0.1:" + address.port, {
            method: "POST",
            redirect: "error",
            signal,
            headers: { authorization: "Bearer " + token, "content-type": "application/json" },
            body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
          });
          const data = (await res.json()) as { id: string; result: unknown };
          if (!res.ok || data.id !== id) throw Error(token);
          return data.result;
        },
      };
    });
  }
  const contexts: string[] = [];
  const system: string[] = [];
  let selected = personal;
  const client = async () =>
    open(
      t,
      async (sql, atomic, caller) => {
        const { files, session } = fixtures(sql, atomic);
        const mcp = await mcpService(
          caller,
          [
            await issue(caller, selected, () => !state.revoked),
            await issue("other-caller", selected === personal ? work : personal),
          ],
          broker,
        );
        return { files, session, mcp };
      },
      grant(undefined, (context) => {
        contexts.push(JSON.stringify(context));
        system.push(JSON.stringify(context.messages.filter((m) => m.role === "system")));
      }),
    );
  const clean = async (c: Awaited<ReturnType<typeof client>>) => {
    const output =
      JSON.stringify([c.frames, contexts]) +
      (await Promise.all((await readdir(c.dir)).map((file) => readFile(join(c.dir, file), "latin1")))).join(
        "",
      );
    for (const value of hidden) assert.ok(!output.includes(value), "Private MCP data escaped");
  };
  return {
    client,
    clean,
    calls,
    listed,
    broker,
    state,
    system,
    select: (c: Connection) => {
      selected = c;
    },
  };
}

test("scoped discovery and fixed arguments isolate two accounts across a move with no compute", async (t) => {
  const f = await fixture(t);
  const c = await f.client();
  assert.deepEqual(f.listed, [personal.account, personal.account]);
  await c.thread.setHome("a");
  await c.submit("one", "mcp alpha");
  const { approvalId } = await c.wait("toolProposed");
  assert.match(f.system[0], /mcp_sample/);
  assert.doesNotMatch(f.system[0], /weave_shell|"project"/);
  assert.deepEqual(f.calls, []);
  await c.thread.setHome("b");
  await c.restart();
  await c.command("allow", "one", answer(approvalId));
  await c.wait("turnEnded");
  assert.equal((await c.wait("assistant")).text, "Received created");
  f.select(work);
  const second = await f.client();
  await second.submit("two", "mcp beta");
  await second.command("yes", "two", answer((await second.wait("toolProposed")).approvalId));
  await second.wait("turnEnded");
  assert.deepEqual(
    f.calls,
    ["alpha", "beta"].map((text, i) => ({
      account: [personal, work][i].account,
      payload: { name: permission.tool, arguments: { text, ...permission.fixed } },
    })),
  );
  await f.clean(c);
  await f.clean(second);
});

test("denied, missing, expired or forged access cannot reach a broker", async (t) => {
  const f = await fixture(t);
  const a = await issue("owner");
  assert.equal(JSON.stringify(a), JSON.stringify(a.reference));
  assert.notEqual((await issue("owner", work)).reference, a.reference);
  assert.equal(
    (
      await issue("owner", personal, () => {
        throw Error("offline");
      })
    ).active(),
    false,
  );
  assert.equal((await issue("owner", personal, () => true, permission, Date.now() - 1)).active(), false);
  const c = await f.client();
  await c.submit("one", "mcp denied");
  await c.command("deny", "one", answer((await c.wait("toolProposed")).approvalId, false));
  await c.wait("turnEnded");
  const s = await mcpService("owner", [a], f.broker);
  const req = { name: "mcp_sample", home: null };
  const forged: JsonObject[] = [
    { text: "a", project: "other" },
    { text: "a", account: "other" },
    { text: 42 },
  ];
  for (const args of forged) assert.equal(s.resolve({ ...req, args }), null);
  assert.deepEqual(s.resolve({ ...req, args: { text: "ok" } }), { grant: a.reference });
  await assert.rejects(mcpService("owner", [a, await issue("owner", work)], f.broker), /Ambiguous/);
  await assert.rejects(mcpService("owner", [a, await issue("owner", work)], new Map()), /Ambiguous/);
  assert.deepEqual((await mcpService("someone", [a], f.broker)).tools, []);
  await assert.rejects(
    open(t, (sql, atomic) => ({ ...fixtures(sql, atomic), mcp: s })),
    /Wrong service caller/,
  );
  f.state.offline = true;
  assert.deepEqual((await mcpService("owner", [a], f.broker)).tools, []);
  assert.deepEqual(f.calls, []);
  await f.clean(c);
});

for (const change of [
  "replace",
  "revoke",
  "restart-revoked",
  "offline",
  "changed",
  "unsafe",
  "lost",
] as const) {
  test("MCP approval revalidation and recovery, " + change, async (t) => {
    const f = await fixture(t);
    const c = await f.client();
    await c.submit("one", "mcp publish");
    const { approvalId } = await c.wait("toolProposed");
    if (change === "replace") {
      f.select(work);
      await c.restart();
    } else if (change === "revoke" || change === "restart-revoked") {
      f.state.revoked = true;
      if (change === "restart-revoked") await c.restart();
    } else f.state[change] = true;
    await c.command("ok", "one", answer(approvalId));
    const ended = await c.wait("turnEnded");
    assert.equal(
      (await c.wait("toolEnded")).outcome,
      change === "lost" ? "unknown" : change === "unsafe" ? "succeeded" : "failed",
    );
    if (change === "lost") assert.equal(ended.outcome.kind, "failed");
    if (f.state.revoked) {
      await c.submit("two", "hello");
      await c.wait("turnEnded", 2);
      assert.doesNotMatch(f.system.at(-1)!, /mcp_sample/);
    }
    await f.clean(c);
    await c.restart();
    await c.command("ok", "one", answer(approvalId));
    assert.equal(f.calls.length, change === "lost" || change === "unsafe" ? 1 : 0);
    await f.clean(c);
  });
}

test("a broker can scope different tool catalogs to Grants on the same Connection", async () => {
  const a = await issue("owner");
  const b = await Access.issue(
    personal,
    {
      ...a.grant,
      id: "read-issue",
      permission: { ...permission, tool: "get_issue", alias: "mcp_read" },
    },
    () => true,
  );
  const listed: string[] = [];
  const broker: McpBroker = async (access) => ({
    safe: () => true,
    async request(method) {
      assert.equal(method, "tools/list");
      listed.push(access.reference);
      const p = access.grant.permission;
      assert.equal(p.kind, "mcp");
      return { tools: [{ name: p.tool, inputSchema: p.schema }] };
    },
  });
  const service = await mcpService("owner", [a, b], new Map([[personal.broker, broker]]));
  assert.deepEqual(
    service.tools.map((t) => t.name),
    ["mcp_sample", "mcp_read"],
  );
  assert.deepEqual(listed, [a.reference, b.reference]);
  assert.deepEqual(service.resolve({ name: "mcp_read", args: { text: "issue" }, home: null }), {
    grant: b.reference,
  });
});

test("incomplete, ambiguous and changing MCP catalogs fail closed", async () => {
  const a = await issue("owner");
  const tool = { name: permission.tool, inputSchema: schema };
  const listing = async (reply: unknown) =>
    mcpService(
      "owner",
      [a],
      new Map([
        [
          personal.broker,
          async () => ({
            safe: () => true,
            async request() {
              return reply;
            },
          }),
        ],
      ]),
    );
  for (const reply of [{ tools: [tool], nextCursor: "loop" }, { tools: [tool, tool] }, { tools: [] }, null]) {
    assert.deepEqual((await listing(reply)).tools, []);
  }
});

test("revocation during broker preflight wins the race with an approved call", async (t) => {
  let live = true;
  let lists = 0;
  let calls = 0;
  const c = await open(t, async (sql, atomic, caller) => {
    const access = await issue(caller, personal, () => live);
    const broker: McpBroker = async () => ({
      safe: () => true,
      async request(method) {
        if (method === "tools/call") calls++;
        if (++lists === 2) live = false;
        return { tools: [{ name: permission.tool, inputSchema: schema }] };
      },
    });
    return {
      ...fixtures(sql, atomic),
      mcp: await mcpService(caller, [access], new Map([[personal.broker, broker]])),
    };
  });
  await c.submit("one", "mcp change");
  await c.command("ok", "one", answer((await c.wait("toolProposed")).approvalId));
  await c.wait("turnEnded");
  assert.equal(lists, 2);
  assert.equal(calls, 0);
});
