import assert from "node:assert/strict";
import { authorization, callback, register } from "./oauth.ts";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fixture, command, backgroundCommand, read, encoded } from "./fly-fixture.ts";
import { control } from "./process.ts";
import { client } from "./paired-cli.ts";

const options = { skip: !process.env.WEAVE_TEST_PRIVATE, timeout: 90000 };
const withCli = { ...options, skip: options.skip || !process.env.WEAVE_TEST_TREE_CLI };
const bearer = (access: string) => ({ Authorization: "Bearer " + access });

async function begin(origin: string) {
  const { url, state, token, refresh } = await authorization(origin);
  const page = await fetch(url, { redirect: "manual" });
  assert.equal(page.status, 200);
  const body = await page.text();
  assert.ok(body.includes("Synthetic &lt;client&gt;") && !body.includes("<client>"));
  assert.ok(body.includes(callback));
  const handle = body.match(/name="handle" value="([^"]+)"/)?.[1];
  const request = body.match(/mc-[\w-]{22}/)?.[0];
  const cookie = page.headers.get("set-cookie")?.split(";")[0];
  assert.ok(handle && cookie && request);
  const decide = (decision = "approve", session = cookie, source = origin) =>
    fetch(origin + "/authorize", {
      method: "POST",
      body: new URLSearchParams({ handle, decision }),
      headers: { cookie: session, origin: source },
      redirect: "manual",
    });
  const receive = async (decision: string) => {
    const reply = await decide(decision);
    assert.equal(reply.status, 303);
    const address = new URL(reply.headers.get("location")!);
    assert.equal(address.origin + address.pathname, callback);
    assert.ok(address.searchParams.get("state") === state);
    return address.searchParams;
  };
  return { url, request, decide, receive, token, refresh };
}
type Tokens = { access_token: string; refresh_token: string; expires_in: number };
async function tokens(result: Response) {
  assert.equal(result.status, 200);
  const t = (await result.json()) as Tokens;
  assert.ok(t.access_token && t.refresh_token && t.expires_in <= 900);
  return t;
}
async function session(t: TestContext, origin: string, access: string) {
  const sdk = new Client({ name: "independent-client", version: "1" });
  const transport = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), {
    requestInit: { headers: bearer(access) },
  });
  await sdk.connect(transport);
  t.after(() => sdk.close());
  async function call(name: string, args: Record<string, unknown> = {}, deny = false) {
    const response = await sdk.callTool({ name, arguments: args });
    if (deny) {
      assert.equal(response.isError, true);
      return;
    }
    assert.ok(!response.isError, name + " failed");
    const data = response.structuredContent as Record<string, unknown>;
    assert.equal(data.untrusted, true);
    return data;
  }
  return { sdk, call };
}

test("without the MCP binding existing devices still work and no OAuth routes exist", options, async (t) => {
  const { p, mac, f } = await fixture(t, true);
  for (const path of [
    "/mcp",
    "/authorize",
    "/oauth/token",
    "/oauth/register",
    "/.well-known/oauth-authorization-server",
    "/.well-known/oauth-protected-resource/mcp",
  ])
    assert.equal((await fetch(p.origin + path)).status, 404);
  assert.equal((await mac.catalog(read)).kind, "tree");
  assert.deepEqual(f.events, []);
});

test("MCP discovery, registration, consent binding and denial never start Compute", options, async (t) => {
  const {
    p: { origin },
    f,
  } = await fixture(t, true, false, true);
  const entry = origin + "/mcp";
  const challenge = await fetch(entry, { method: "POST" });
  assert.equal(challenge.status, 401);
  assert.ok(challenge.headers.get("www-authenticate")?.includes("resource_metadata"));
  const metadata = await fetch(origin + "/.well-known/oauth-protected-resource/mcp");
  assert.equal(metadata.status, 200);
  const resource = (await metadata.json()) as { resource: string; authorization_servers: string[] };
  assert.equal(resource.resource, entry);
  assert.deepEqual(resource.authorization_servers, [origin]);
  const config = await fetch(origin + "/.well-known/oauth-authorization-server");
  const discovery = (await config.json()) as Record<string, unknown>;
  assert.equal(discovery.registration_endpoint, origin + "/oauth/register");
  assert.deepEqual(discovery.code_challenge_methods_supported, ["S256"]);
  for (const redirect of [
    "https://other.invalid/cb",
    "http://localhost.invalid:5555",
    "http://u@127.0.0.1:1234/cb",
  ])
    assert.equal((await register(origin, redirect)).status, 400);
  assert.equal(
    (await fetch(entry, { method: "POST", headers: { origin: "https://other.invalid" } })).status,
    403,
  );
  assert.equal((await fetch(entry + "?access_token=fake")).status, 404);
  assert.equal((await fetch(entry, { method: "POST", body: ".".repeat(32769) })).status, 413);
  assert.equal((await fetch(origin + "/test-grant")).status, 404);
  const grant = await begin(origin);
  assert.equal((await grant.decide()).status, 409);
  assert.equal((await grant.decide("deny", "", origin)).status, 400);
  const denied = await grant.receive("deny");
  assert.equal(denied.get("error"), "access_denied");
  assert.ok(!denied.has("code"));
  assert.equal((await grant.decide()).status, 400);
  for (const [key, value] of [
    ["scope", "owner"],
    ["code_challenge_method", "plain"],
    ["resource", origin + "/owner"],
    ["state", ""],
  ]) {
    const u = new URL(grant.url);
    u.searchParams.set(key, value);
    assert.equal((await fetch(u, { redirect: "manual" })).status, 400, key);
  }
  assert.deepEqual(f.events, []);
});

test("a racing second code redemption invalidates the only issued token", withCli, async (t) => {
  const { p, f } = await fixture(t, true, false, true);
  const { json } = await client(t, p);
  const auth = await begin(p.origin);
  await json(
    "compute",
    "--json",
    "grants",
    "issue",
    "Race",
    "--project",
    "working",
    "--computer",
    "fly-sprite",
    "--connect",
    auth.request,
  );
  const code = (await auth.receive("approve")).get("code");
  assert.ok(code);
  const results = await Promise.all([auth.token(code), auth.token(code)]);
  assert.deepEqual(results.map((v) => v.status).sort(), [200, 400]);
  const creds = await tokens(results.find((v) => v.ok)!);
  assert.equal((await fetch(p.origin + "/mcp", { headers: bearer(creds.access_token) })).status, 401);
  assert.equal((await auth.refresh(creds.refresh_token)).status, 400);
  assert.equal(f.launches, 0);
});

test(
  "paired CLI links one grant, SDK reconnects after launch and revocation stops access",
  withCli,
  async (t) => {
    const { p, f, mac, ipad } = await fixture(t, true, false, true);
    const { json, cli } = await client(t, p);
    const auth = await begin(p.origin);
    const grantArgs = [
      "compute",
      "--json",
      "grants",
      "issue",
      "Native",
      "--project",
      "working",
      "--computer",
      "fly-sprite",
      "--permission",
      "inspect,run,logs,stop,background",
      "--tree-access",
      "write",
      "--max-runs",
      "2",
      "--allow-metered",
      "--trust-shared",
      "--connect",
      auth.request,
    ];
    const { grant } = await json(...grantArgs);
    assert.equal(grant.state, "active");
    assert.equal((await auth.decide("approve", "bad=1")).status, 400);
    assert.equal((await auth.decide("approve", "", "https://other.invalid")).status, 403);
    const code = (await auth.receive("approve")).get("code");
    assert.ok(code);
    assert.equal((await auth.decide()).status, 400);
    await cli(grantArgs, /unavailable/);
    const creds = await tokens(await auth.token(code));
    const first = await session(t, p.origin, creds.access_token);
    const names = (await first.sdk.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "weave_computers",
      "weave_inspect",
      "weave_logs",
      "weave_plan",
      "weave_processes",
      "weave_run",
      "weave_stop",
    ]);
    await p.operator("compute/authorize", f.grant);
    const calls = f.events.length;
    const menu = await first.call("weave_computers");
    assert.ok(menu?.choices);
    const input = { key: "once", command };
    await first.call("weave_plan", { ...input, kind: "decide", allow: true }, true);
    await first.call("weave_plan", { ...input, requirements: { computer: "other" } }, true);
    const plan = await first.call("weave_plan", input);
    const { id, approval, placement } = plan as {
      id: string;
      approval: string;
      placement: Record<string, unknown>;
    };
    assert.equal(placement.revision, 2);
    assert.equal(placement.computer, "fly-sprite");
    assert.equal((await first.call("weave_run", { id, approval }))?.kind, "waiting");
    assert.equal(f.events.length, calls);
    await first.sdk.close();
    await p.restart();
    const next = await tokens(await auth.refresh(creds.refresh_token));
    const second = await session(t, p.origin, next.access_token);
    assert.equal((await second.call("weave_plan", input))?.id, id);
    const agree = await ipad.catalog({
      kind: "compute",
      action: { kind: "decide", id, approval, allow: true },
    });
    assert.equal(agree.kind, "compute");
    const end = await control(mac).until(id, (a) => !!a.published);
    assert.equal(end.exitCode, 7);
    assert.equal((await second.call("weave_run", { id, approval }))?.kind, "status");
    assert.equal((await second.call("weave_inspect", { id }))?.kind, "status");
    assert.equal((await second.call("weave_logs", { id, cursor: 0 }))?.kind, "logs");
    assert.equal(f.launches, 1);
    const edited = await mac.catalog(read);
    assert.ok(
      edited.kind === "tree" && edited.result.kind === "read" && edited.result.data === encoded("result\n"),
    );
    await json("compute", "--json", "grants", "revoke", grant.id);
    assert.equal((await auth.refresh(next.refresh_token)).status, 400);
    assert.equal((await fetch(p.origin + "/mcp", { headers: bearer(next.access_token) })).status, 401);
    await assert.rejects(second.sdk.listTools());
    assert.equal(f.launches, 1);
    assert.deepEqual(p.outbound, []);
  },
);

test(
  "MCP Terminal approval is distinct from command approval and the owner takes over on first input",
  withCli,
  async (t) => {
    const { p, f, mac } = await fixture(t, true, false, true);
    const { json, cli } = await client(t, p);
    const auth = await begin(p.origin);
    const { grant } = await json(
      "compute",
      "--json",
      "grants",
      "issue",
      "External shell",
      "--project",
      "working",
      "--computer",
      "fly-sprite",
      "--permission",
      "inspect,run,terminal,control,logs,stop",
      "--automatic",
      "--tree-access",
      "write",
      "--allow-metered",
      "--trust-shared",
      "--connect",
      auth.request,
    );
    const code = (await auth.receive("approve")).get("code");
    assert.ok(code);
    const creds = await tokens(await auth.token(code));
    const { sdk, call } = await session(t, p.origin, creds.access_token);
    await p.operator("compute/authorize", f.grant);
    const list = await sdk.listTools();
    assert.equal(list.tools.filter((t) => t.name.startsWith("weave_terminal_")).length, 4);
    const open = { shell: "bash", key: "persistent" };
    const first = await call("weave_terminal_open", open);
    assert.equal(first?.kind, "waiting");
    const { id, approval } = first?.plan as { id: string; approval: string };
    const args = ["compute", "approve", id, "--approval", approval];
    await cli(args, /unavailable/);
    assert.equal(f.launches, 0);
    assert.match((await cli(["compute", "approvals"])).toString(), /--allow-control/);
    await cli([...args, "--allow-control"]);
    const owner = control(mac);
    const running = await owner.until(id, (a) => a.state === "running");
    assert.equal(running.controller, "client:" + grant.id);
    assert.equal((await call("weave_terminal_open", open))?.id, id);
    const input = { id, epoch: 0, key: "input", text: "echo test\n" };
    await call("weave_terminal_input", input);
    await call("weave_terminal_input", input);
    await call("weave_terminal_resize", { id, epoch: 0, key: "size", columns: 66, rows: 21 });
    await sdk.close();
    const fresh = await session(t, p.origin, creds.access_token);
    const output = await fresh.call("weave_terminal_read", { id, cursor: 0 });
    assert.ok(JSON.stringify(output?.output).includes("echo test"));
    await owner.action({ ...input, kind: "input", key: "owner", text: "mine\n" });
    for (const epoch of [0, 1]) {
      await fresh.call("weave_terminal_input", { ...input, key: "other", epoch }, true);
      await fresh.call("weave_terminal_resize", { id, epoch, key: "later", columns: 30, rows: 20 }, true);
    }
    const current = await owner.until(id, (a) => a.epoch === 1);
    assert.equal(current.controller, null);
    assert.deepEqual(f.terminal, ["echo test\n", "resize 66x21", "mine\n"]);
    f.release();
    assert.equal((await owner.until(id, (a) => a.state === "succeeded")).exitCode, 0);
    assert.equal(f.launches, 1);
  },
);

test(
  "an independently approved background Process outlives the session and stop is idempotent",
  withCli,
  async (t) => {
    const { p, f, mac } = await fixture(t, true, false, true);
    const { json, cli } = await client(t, p);
    const auth = await begin(p.origin);
    const issue = [
      "compute",
      "--json",
      "grants",
      "issue",
      "Jobs",
      "--project",
      "working",
      "--computer",
      "fly-sprite",
      "--permission",
      "inspect,run,background,logs,stop",
      "--tree-access",
      "write",
      "--allow-metered",
      "--trust-shared",
      "--connect",
    ];
    await json(...issue, auth.request);
    const code = (await auth.receive("approve")).get("code");
    assert.ok(code);
    const creds = await tokens(await auth.token(code));
    await p.operator("compute/authorize", f.grant);
    const first = await session(t, p.origin, creds.access_token);
    const menu = await first.call("weave_computers");
    const { options, revision } = menu?.choices as { options: { id: string }[]; revision: string };
    const args = {
      key: "job",
      choice: options[0].id,
      expected: revision,
      background: true,
      command: backgroundCommand,
    };
    const declined = await first.call("weave_plan", { ...args, key: "reject" });
    const denied = { id: String(declined?.id), approval: String(declined?.approval) };
    assert.equal((await first.call("weave_run", denied))?.kind, "waiting");
    await cli(["compute", "deny", denied.id, "--approval", denied.approval]);
    assert.equal((await first.call("weave_run", denied))?.kind, "denied");
    assert.equal(f.launches, 0);
    const plan = await first.call("weave_plan", args);
    const { id, approval } = plan as { id: string; approval: string };
    assert.equal((await first.call("weave_run", { id, approval }))?.kind, "waiting");
    await cli(["compute", "approve", id, "--approval", approval]);
    await control(mac).until(id, (a) => a.state === "running");
    await first.sdk.close();
    const other = await begin(p.origin);
    await json(...issue, other.request);
    const secondCode = (await other.receive("approve")).get("code");
    assert.ok(secondCode);
    const separate = await session(t, p.origin, (await tokens(await other.token(secondCode))).access_token);
    await separate.call("weave_logs", { id }, true);
    await separate.call("weave_stop", { id, key: "interrupt" }, true);
    assert.deepEqual((await separate.call("weave_processes"))?.processes, []);
    const next = await session(t, p.origin, creds.access_token);
    assert.equal((await next.call("weave_plan", args))?.id, id);
    await next.call("weave_plan", { ...args, command: "different" }, true);
    const log = await next.call("weave_logs", { id });
    const output = log?.output as { stream: string; text: string }[];
    assert.deepEqual(
      output.map((r) => [r.stream, r.text]),
      [
        ["stdout", "ready\n"],
        ["stderr", "warning\n"],
      ],
    );
    assert.equal(log?.gap, false);
    assert.deepEqual((await next.call("weave_logs", { id, cursor: log.next }))?.output, []);
    const stop = { key: "interrupt", id };
    await next.call("weave_stop", stop);
    await control(mac).until(id, (a) => a.state === "cancelled" && a.published != null);
    await next.call("weave_stop", stop);
    assert.equal(f.events.filter((e) => e === "signal").length, 1);
    assert.equal(f.launches, 1);
  },
);
