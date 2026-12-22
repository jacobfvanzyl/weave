import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  chmod,
  copyFile,
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import {
  gitWorktree,
  loseLaunch,
  loseReplies,
  losePack,
  loseDeleteReplies,
  packGap,
  reorderedUpload,
  changeFirstSeal,
  holdPartReply,
  renames,
  legacyTransfer,
} from "./worktree.ts";
import { generate, fileCount, byteCount } from "./worktree-fixture.ts";
import { flushResult } from "../archive.ts";
import { flushArchive } from "../../scripts/tree-backup.ts";
import { authorization, callback, register } from "./oauth.ts";
import { test, type TestContext } from "node:test";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { fixture, command, backgroundCommand, edit as pairedEdit, read, encoded } from "./fly-fixture.ts";
import { outbound } from "./outbound.ts";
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
  const link = body.match(/>([0-9A-F]{5}-[0-9A-F]{5})<\//)?.[1];
  const cookie = page.headers.get("set-cookie")?.split(";")[0];
  assert.ok(handle && cookie && request && link);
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
  return { url, request, link, decide, receive, token, refresh };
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

// T3 can show just the descriptions or expose the entire handshake. Check
// both, including the input schemas that are supplied to the model.
async function discovery(sdk: Client) {
  const instructions = sdk.getInstructions() ?? "";
  const { tools } = await sdk.listTools();
  const descriptions = new Map(tools.map(({ name, description }) => [name, description ?? ""]));
  const catalog = JSON.stringify([instructions, tools]);
  for (const name of new Set(catalog.match(/weave_[a-z_]+/g))) {
    assert.ok(descriptions.has(name), "Discovery references a hidden tool " + name);
  }
  return { instructions, descriptions, catalog };
}

test("without the MCP binding existing devices still work and no OAuth routes exist", options, async (t) => {
  const { p, mac, f } = await fixture(t, true);
  const reply = await mac.catalog({ kind: "features" });
  assert.ok(reply.kind === "features" && !reply.features.includes("personalLinksV1"));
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
    ipad,
  } = await fixture(t, true, false, true);
  const reply = await ipad.catalog({ kind: "features" });
  assert.ok(reply.kind === "features" && reply.features.includes("personalLinksV1"));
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
    const { instructions, catalog } = await discovery(first.sdk);
    assert.match(instructions, /granted Working Tree/);
    assert.doesNotMatch(catalog, /weave_tree|weave_projects|weave_attach|--here|weave_link_compute|weave_worktree_run/);
    const names = (await first.sdk.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, [
      "weave_commands",
      "weave_computers",
      "weave_exec",
      "weave_output",
      "weave_status",
      "weave_stop",
      "weave_wait",
    ]);
    await p.operator("compute/authorize", f.grant);
    const calls = f.events.length;
    const menu = await first.call("weave_computers");
    assert.equal(menu?.kind, "inventory");
    assert.match(String(menu.guidance), /owner approval/);
    assert.doesNotMatch(String(menu.guidance), /weave_tree|weave_projects|weave_attach|--here|weave_link_compute/);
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
    const pending = await first.call("weave_run", { id, approval });
    assert.equal(pending?.kind, "waiting");
    assert.match(String(pending.review), /Home → Awaiting your approval/);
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
    assert.ok(list.tools.some((t) => t.name === "weave_exec"));
    assert.ok(list.tools.some((t) => t.name === "weave_input"));
    assert.ok(list.tools.some((t) => t.name === "weave_resize"));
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
      "inspect,run,background,logs,stop,readFiles",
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
    assert.ok(menu?.computers);
    const args = {
      key: "job",
      background: true,
      command: backgroundCommand,
      requirements: { revision: 2, computer: "fly-sprite" },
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
    const inFlight = (await first.call("weave_tree"))?.publications as {
      pending: { id: string; published: number | null }[];
    };
    assert.deepEqual(
      inFlight.pending.map((p) => p.id),
      [id],
    );
    assert.equal(inFlight.pending[0].published, null);
    await first.sdk.close();
    const other = await begin(p.origin);
    await json(...issue, other.request);
    const secondCode = (await other.receive("approve")).get("code");
    assert.ok(secondCode);
    const separate = await session(t, p.origin, (await tokens(await other.token(secondCode))).access_token);
    assert.deepEqual((await separate.call("weave_tree"))?.publications, { pending: [], more: false });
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

async function fileSession(
  t: TestContext,
  p: Awaited<ReturnType<typeof fixture>>["p"],
  permissions = "readFiles,editFiles",
  project = "working",
  compute = false,
) {
  const cli = await client(t, p);
  const auth = await begin(p.origin);
  const { grant } = await cli.json(
    "compute",
    "--json",
    "grants",
    "issue",
    "Files",
    "--project",
    project,
    "--permission",
    permissions,
    "--tree-access",
    permissions === "readFiles" ? "read" : "write",
    ...(compute ? ["--computer", "fly-sprite", "--allow-metered", "--trust-shared"] : []),
    "--connect",
    auth.request,
  );
  const code = (await auth.receive("approve")).get("code");
  assert.ok(code);
  const creds = await tokens(await auth.token(code));
  const resume = () => session(t, p.origin, creds.access_token);
  return { ...(await resume()), ...cli, resume, grant, creds };
}

test(
  "MCP file-only discovery, read, search and edits use pinned PandoFS revisions with no Computer",
  withCli,
  async (t) => {
    const { p, f, ipad } = await fixture(t, true, false, true);
    const { call, grant, sdk, json } = await fileSession(t, p);
    assert.ok(
      !(await sdk.listTools()).tools.some(({ name }) =>
        ["weave_publish", "weave_worktree_run", "weave_worktree_status"].includes(name),
      ),
    );
    await assert.rejects(call("weave_publish", { request: "1".repeat(64) }), /Tool weave_publish not found/);
    assert.deepEqual(grant.policy.computers, []);
    const { instructions, catalog } = await discovery(sdk);
    assert.match(instructions, /PandoFS/);
    assert.doesNotMatch(catalog, /weave_exec|weave_computers|weave_projects|--here|managed Computer/);
    assert.deepEqual((await sdk.listTools()).tools.map((t) => t.name).sort(), [
      "weave_edit",
      "weave_list",
      "weave_read",
      "weave_remove",
      "weave_rename",
      "weave_search",
      "weave_tree",
      "weave_write",
    ]);
    const tree = await call("weave_tree");
    assert.equal(tree?.tree, "working");
    const archive = tree?.archive as { tree: string; head: unknown; pendingBytes: number };
    assert.equal(archive.tree, "working");
    assert.deepEqual(archive.head, tree.head);
    assert.ok(archive.pendingBytes >= 0);
    assert.match(String(tree.guidance), /weave_read/);
    assert.match(String(tree.guidance), /weave_write/);
    assert.doesNotMatch(String(tree.guidance), /weave_exec/);
    const base = tree?.head as { revision: number; revisionId: string };
    assert.equal(base.revision, 2);
    assert.equal((await call("weave_list", { base }))?.kind, "list");
    const args = { base, path: "project" };
    assert.equal((await call("weave_read", args))?.data, "original");
    const items = (await call("weave_search", { base, query: "ginal" }))?.items as {
      path: string;
      offset: number;
    }[];
    assert.equal(items[0]?.path, "project");
    assert.equal(items[0]?.offset, 3);
    for (const path of [
      "../project",
      "/project",
      "a/../../project",
      ".env",
      ".git/config",
      "node_modules/secret",
    ]) {
      await call("weave_read", { base, path }, true);
      await call("weave_write", { base, key: "other", path, data: "bad" }, true);
    }
    await call("weave_read", { ...args, tree: "another" }, true);
    await call("weave_read", { ...args, base: { ...base, revision: 1 } }, true);
    const edit = { ...args, key: "replace", oldText: "original", newText: "updated" };
    const saved = await call("weave_edit", edit);
    assert.equal(saved?.kind, "saved");
    assert.deepEqual(await call("weave_edit", edit), saved);
    await call("weave_edit", { ...edit, newText: "wrong" }, true);
    await call("weave_edit", { ...edit, key: "new" }, true);
    assert.equal((await call("weave_read", args))?.data, "original");
    assert.equal((await call("weave_read", { ...args, base: saved?.head }))?.data, "updated");
    const paired = await ipad.catalog(read);
    assert.ok(
      paired.kind === "tree" && paired.result.kind === "read" && paired.result.data === encoded("updated"),
    );
    assert.equal(paired.result.revision, (saved?.head as { revisionId: string }).revisionId);
    const moved = await call("weave_rename", { ...args, base: saved?.head, key: "move", to: "src/new" });
    assert.equal((await call("weave_read", { base: moved?.head, path: "src/new" }))?.data, "updated");
    await call("weave_remove", { base: moved?.head, path: "src/new", key: "delete" });
    assert.deepEqual(await call("weave_edit", edit), saved);
    assert.deepEqual((await call("weave_tree", { revision: 2 }))?.base, base);
    assert.deepEqual((await call("weave_tree", { revision: 3 }))?.base, saved?.head);
    await call("weave_tree", { revision: 99 }, true);
    await json(
      "compute",
      "--json",
      "grants",
      "narrow",
      grant.id,
      "--permission",
      "readFiles",
      "--tree-access",
      "read",
    );
    assert.equal(
      (await sdk.listTools()).tools.some((t) => t.name === "weave_edit"),
      false,
    );
    await assert.rejects(call("weave_edit", edit), /Tool weave_edit not found/);
    await call("weave_tree", { key: "replace" }, true);
    assert.equal((await call("weave_read", args))?.data, "original");
    assert.equal(f.launches, 0);
    assert.deepEqual(f.events, []);
  },
);

test(
  "MCP file chunks resume after a restart, never expose partial data and refuse a competing paired save",
  withCli,
  async (t) => {
    const { p, f, mac, confirmed } = await fixture(t, true, false, true);
    const files = await fileSession(t, p);
    const base = (await files.call("weave_tree"))?.head;
    const bytes = Buffer.from("\ufeff" + "a".repeat(8188) + "🐈 tail");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const part = (offset: number) => ({
      base,
      path: "project",
      key: "batch",
      encoding: "base64",
      data: bytes.subarray(offset, offset + 8192).toString("base64"),
      upload: { offset, size: bytes.length, sha256 },
    });
    await files.call("weave_write", part(8192), true);
    const first = await files.call("weave_write", part(0));
    assert.equal(first?.next, 8192);
    assert.deepEqual((await files.call("weave_tree"))?.head, base);
    assert.equal((await files.call("weave_read", { base, path: "project" }))?.data, "original");
    await files.sdk.close();
    await p.restart();
    const { call } = await files.resume();
    const status = await call("weave_tree", { key: "batch" });
    assert.equal((status?.write as { next: number }).next, 8192);
    assert.deepEqual(await call("weave_write", part(0)), first);
    await call("weave_write", { ...part(0), data: Buffer.alloc(8192).toString("base64") }, true);
    const complete = await call("weave_write", part(8192));
    assert.equal(complete?.kind, "saved");
    assert.deepEqual(await call("weave_write", part(8192)), complete);
    const keyState = (await call("weave_tree", { key: "batch" }))?.write as { head: unknown };
    assert.deepEqual(keyState.head, complete?.head);
    const target = { path: "project", base: complete?.head };
    const text = await call("weave_read", target);
    assert.equal(text?.next, 8191);
    const tail = await call("weave_read", { ...target, offset: text?.next });
    assert.equal(tail?.next, null);
    assert.equal(String(text?.data) + String(tail?.data), bytes.toString());
    assert.equal((await call("weave_read", { ...target, encoding: "base64" }))?.data, part(0).data);
    const head = complete?.head as { revisionId: string };
    assert.notEqual(head.revisionId, confirmed);
    const next = { ...target, key: "race" };
    await call("weave_write", { ...part(0), ...next });
    const saved = await mac.catalog(pairedEdit(head.revisionId, "paired"));
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    await call("weave_write", { ...part(8192), ...next }, true);
    const now = await call("weave_tree", { key: "race" });
    assert.equal((now?.write as { state: string }).state, "conflict");
    assert.equal((await call("weave_read", { path: "project", base: now?.head }))?.data, "paired");
    assert.deepEqual(await call("weave_write", part(8192)), complete);
    assert.equal(f.launches, 0);
  },
);

test(
  "MCP file scopes cannot cross Projects or borrow another connection's permissions",
  withCli,
  async (t) => {
    const { p, f, mac } = await fixture(t, true, false, true);
    const project = await mac.catalog({ kind: "createProject", name: "separate", key: "separate" });
    assert.ok(project.kind === "project");
    const reader = await fileSession(t, p, "readFiles");
    const editor = await fileSession(t, p, "editFiles", project.project.id);
    const names = async (session: typeof editor) => (await session.sdk.listTools()).tools.map((t) => t.name);
    assert.ok(!(await names(editor)).includes("weave_read"));
    assert.ok(!(await names(reader)).includes("weave_write"));
    const from = await reader.call("weave_tree");
    const to = await editor.call("weave_tree");
    await discovery(reader.sdk);
    await discovery(editor.sdk);
    assert.doesNotMatch(String(from?.guidance), /weave_write|weave_edit|weave_exec/);
    assert.doesNotMatch(String(to?.guidance), /weave_read|weave_edit|weave_exec/);
    assert.match(String(to?.guidance), /weave_write/);
    assert.equal(to?.tree, project.project.id);
    await reader.call("weave_list", { base: to?.head }, true);
    const write = { path: "project", key: "create", data: "private", createOnly: true };
    await editor.call("weave_write", { ...write, base: from?.head }, true);
    const saved = await editor.call("weave_write", { ...write, base: to?.head });
    await reader.call("weave_read", { path: "project", base: saved?.head }, true);
    assert.equal((await reader.call("weave_read", { path: "project", base: from?.head }))?.data, "original");
    const check = await mac.catalog({
      kind: "projectTree",
      project: project.project.id,
      action: read.action,
    });
    assert.ok(
      check.kind === "tree" && check.result.kind === "read" && check.result.data === encoded("private"),
    );
    await editor.json("compute", "--json", "grants", "revoke", editor.grant.id);
    assert.equal(
      (await fetch(p.origin + "/mcp", { headers: bearer(editor.creds.access_token) })).status,
      401,
    );
    assert.equal(f.launches, 0);
  },
);

test(
  "MCP file-capable connections pin the reviewed plan and report exit separately from publication",
  withCli,
  async (t) => {
    const { p, f, mac, confirmed } = await fixture(t, true, false, true);
    const { call } = await fileSession(t, p, "readFiles,editFiles,inspect,run,logs", "working", true);
    await p.operator("compute/authorize", f.grant);
    const tree = await call("weave_tree");
    const { revision } = tree?.head as { revision: number };
    const raw = { key: "not-implicit", command };
    await call("weave_plan", raw, true);
    await call("weave_plan", { ...raw, requirements: { revision: revision - 1 } }, true);
    const requirements = { computer: "fly-sprite", os: "linux", revision };
    const plan = (await call("weave_plan", { key: "pinned", command, requirements })) as {
      id: string;
      approval: string;
    };
    assert.equal(f.launches, 0);
    const { id, approval } = plan;
    assert.equal((await call("weave_run", { id, approval }))?.kind, "waiting");
    assert.equal(
      (await mac.catalog({ kind: "compute", action: { kind: "decide", id, approval, allow: true } })).kind,
      "compute",
    );
    const end = await control(mac).until(id, (r) => !!r.published);
    assert.equal(end.exitCode, 7);
    assert.equal(end.published, revision + 1);
    const result = (await call("weave_inspect", { id }))?.process as {
      revision: number;
      published: number;
      exitCode: number;
    };
    assert.equal(result.revision, revision);
    assert.equal(result.exitCode, 7);
    assert.equal(result.published, end.published);
    const fresh = await call("weave_tree");
    assert.deepEqual(fresh?.publications, { pending: [], more: false });
    assert.equal((await call("weave_read", { base: fresh?.head, path: "project" }))?.data, "result\n");
    assert.equal(
      (await call("weave_read", { base: { revision, revisionId: confirmed }, path: "project" }))?.data,
      "original",
    );
    await call("weave_plan", { ...raw, requirements }, true);
    assert.equal(f.launches, 1);
  },
);

test(
  "MCP file transfers seal a multipart binary and search across immutable page boundaries",
  { ...withCli, timeout: 240000 },
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call } = await fileSession(t, p);
    const base = (await call("weave_tree"))?.head;
    const content = Buffer.alloc((4 << 20) + 83, 97);
    content.write("boundary", (1 << 20) - 3);
    content[content.length - 1] = 255;
    const sha256 = createHash("sha256").update(content).digest("hex");
    const path = "binary";
    let head: unknown;
    for (let offset = 0; offset < content.length; offset += 8192) {
      const chunk = content.subarray(offset, offset + 8192);
      const saved = await call("weave_write", {
        base,
        path,
        key: "large",
        encoding: "base64",
        data: chunk.toString("base64"),
        createOnly: true,
        upload: { offset, size: content.length, sha256 },
      });
      if (offset + chunk.length < content.length) assert.equal(saved?.next, offset + chunk.length);
      else head = saved?.head;
    }
    assert.ok(head);
    const last = { base: head, path, offset: 4 << 20 };
    assert.equal(
      (await call("weave_read", { ...last, encoding: "base64" }))?.data,
      content.subarray(4 << 20).toString("base64"),
    );
    await call("weave_read", last, true);
    const query = { base: head, query: "boundary" };
    const page = await call("weave_search", query);
    assert.deepEqual(page?.items, []);
    assert.ok(page?.next);
    await call("weave_search", { base, query: "boundary", cursor: page.next }, true);
    const result = await call("weave_search", { ...query, cursor: page.next });
    assert.deepEqual(result?.items, [{ path, id: sha256, offset: (1 << 20) - 3 }]);
    assert.equal(f.launches, 0);
  },
);

test(
  "MCP file changes during paired approval cannot rebase or consume the pending launch",
  withCli,
  async (t) => {
    const { p, f, mac, confirmed } = await fixture(t, true, false, true);
    const { call, cli, json, grant } = await fileSession(t, p, "readFiles,inspect,run,logs", "working", true);
    await p.operator("compute/authorize", f.grant);
    const plan = await call("weave_plan", {
      key: "first",
      command,
      requirements: { computer: "fly-sprite", revision: 2 },
    });
    const id = String(plan?.id),
      approval = String(plan?.approval);
    assert.equal((await call("weave_run", { id, approval }))?.kind, "waiting");
    const saved = await mac.catalog(pairedEdit(confirmed, "new content"));
    assert.ok(saved.kind === "tree" && saved.result.kind === "saved");
    await cli(["compute", "approve", id, "--approval", approval], /unavailable/i);
    assert.equal((await json("compute", "grants", "show", grant.id, "--json")).grant.admitted, 0);
    assert.equal(f.launches, 0);
    const head = (await call("weave_tree"))?.head;
    assert.equal((await call("weave_read", { path: "project", base: head }))?.data, "new content");
  },
);

test(
  "MCP file writes with racing keys publish one head and keep the old revision readable",
  withCli,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call } = await fileSession(t, p);
    const base = (await call("weave_tree"))?.head;
    const request = { base, path: "project", oldText: "original" };
    const race = await Promise.allSettled(
      ["a", "b"].map((key) => call("weave_edit", { ...request, key, newText: key })),
    );
    assert.equal(race.filter((r) => r.status === "fulfilled").length, 1);
    const winner = race[0].status === "fulfilled" ? "a" : "b";
    const head = (await call("weave_tree"))?.head;
    assert.equal((await call("weave_read", { base: head, path: "project" }))?.data, winner);
    assert.equal((await call("weave_read", { base, path: "project" }))?.data, "original");
    assert.equal(f.launches, 0);
  },
);

async function personalSession(t: TestContext, p: Awaited<ReturnType<typeof fixture>>["p"]) {
  const owner = await client(t, p);
  const auth = await begin(p.origin);
  const preview = await owner.json("compute", "link", auth.link.toLowerCase().replace("-", ""), "--json");
  assert.equal(preview.kind, "linkRequest");
  assert.equal(preview.name, "Synthetic <client>");
  assert.equal(preview.request, auth.request);
  assert.equal(preview.callback, new URL(callback).origin);
  assert.equal((await auth.decide()).status, 409);
  const { grant } = await owner.json(
    "compute",
    "link",
    auth.link,
    "--name",
    "My client",
    "--trust-all",
    "--json",
  );
  assert.equal(grant.personal, true);
  assert.ok(grant.signInUntil > Date.now());
  assert.equal(grant.name, "My client");
  assert.equal(grant.state, "active");
  assert.equal(grant.policy.automatic, true);
  assert.equal(grant.policy.budgetMicros, 0);
  const code = (await auth.receive("approve")).get("code")!;
  const creds = await tokens(await auth.token(code));
  return { ...owner, auth, grant, creds, ...(await session(t, p.origin, creds.access_token)) };
}

import { randomUUID, randomBytes } from "node:crypto";
import { execFile, execFileSync, spawnSync, spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { mkdirSync, realpathSync } from "node:fs";
import { promisify } from "node:util";
import { proof, target } from "../direct.ts";
import { digest as registrationDigest } from "../../../compute/engine/proposal.ts";
test(
  "direct reservation and lost launch reply survive restart, release is idempotent and scoped",
  withCli,
  async (t) => {
    const { p, f, status } = await fixture(t, true, false, true);
    const { call, json, grant } = await personalSession(t, p);
    await p.operator("compute/authorize", f.grant);
    const secret = randomBytes(32).toString("hex");
    const link = { request: proof(secret), target: target(f.grant) };
    await p.operator("compute/install-helper", link);
    assert.equal((await call("weave_link_compute", link))?.linked, true);
    const reserve = {
      kind: "reserve",
      id: "fly-sprite",
      uid: 23456,
      gid: 23456,
      maxRuntimeMs: 3600000,
      monthlyLimitMicros: 5000000,
    };
    const release = { kind: "release" };
    const op = async (ticket: string, action: object, code = 200, auth = secret) => {
      const r = await fetch(p.origin + "/compute/direct", {
        method: "POST",
        headers: {
          "X-Compute-Lease": ticket,
          "Content-Type": "application/json",
          Authorization: "Bearer " + auth,
          "X-Compute-Target": link.target,
        },
        body: JSON.stringify(action),
      });
      assert.equal(r.status, code);
      return code === 200 ? await r.json() : null;
    };
    const a = randomUUID(),
      b = randomUUID();
    assert.equal(await op(a, reserve, 403, "0".repeat(64)), null);
    f.extra = true;
    await op(a, reserve, 403);
    const start = { kind: "start", launch: randomUUID(), command: "uname -sm" };
    await op(a, start, 403);
    assert.equal(f.launches, 0);
    f.extra = false;
    assert.deepEqual(await op(a, reserve), { reserved: true });
    assert.deepEqual(await op(a, reserve), { reserved: true });
    assert.deepEqual(await op(b, reserve), { reserved: true });
    await op(a, start);
    for (let i = 0; i < 60 && !f.launches; i++) await new Promise((r) => setTimeout(r, 80));
    assert.equal(f.launches, 1);
    for (let i = 0; i < 100 && f.phase !== "cold"; i++) await new Promise((r) => setTimeout(r, 80));
    await p.restart();
    const seen = (await op(a, { kind: "lookup", launch: start.launch })) as { id: string };
    assert.match(seen.id, /^wp-/);
    assert.deepEqual(await op(a, start), seen);
    await op(a, { ...start, command: "another command" }, 403);
    await op(b, { kind: "stop", id: seen.id }, 403);
    const page = (await op(a, { kind: "read", id: seen.id, cursor: 0 })) as { next: number };
    assert.ok(page.next > 0);
    const last = (await op(a, { kind: "read", id: seen.id, cursor: page.next })) as { exit: unknown };
    assert.deepEqual(last.exit, { kind: "exited", code: 0 });
    await op(a, release);
    await op(a, release);
    assert.deepEqual(await op(a, reserve), { reserved: false });
    await op(b, release);
    assert.equal((await status()).state, "ready");
    assert.equal(f.launches, 1);
    await json("compute", "unlink", grant.id, "--json");
    await op(randomUUID(), reserve, 403);
  },
);
const relayOptions = {
  ...withCli,
  skip:
    withCli.skip || !process.env.COMPUTE_BINARY || !process.env.PANDOFS_ATTACH || !process.env.DIRECT_MODULE,
};
test(
  "one authorized fleet discovers a registered Computer and syncs directly without a hosted tree",
  { ...relayOptions, timeout: 150000 },
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p, f } = installation;
    const { call, json, grant } = await personalSession(t, p);
    await p.operator("compute/authorize", f.grant);
    const home = join(f.disk, "controller");
    const src = join(f.disk, "client");
    for (const dir of [home, src]) await mkdir(dir, { mode: 0o700 });
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        computers: [{ kind: "local", id: "local" }],
        workspace: {
          module: process.env.DIRECT_MODULE,
          options: {
            binary: process.env.PANDOFS_ATTACH,
            trustedLocal: true,
          },
        },
      }),
      { mode: 0o600 },
    );
    const env = { PATH: process.env.PATH, HOME: home, COMPUTE_HOME: home };
    const { arguments: link } = JSON.parse(
      execFileSync(
        process.execPath,
        [
          join(import.meta.dirname, "../../scripts/weave-compute-link.mjs"),
          "install",
          p.origin,
          target(f.grant),
        ],
        { env, encoding: "utf8" },
      ),
    );
    await p.operator("compute/install-helper", link);
    await call("weave_link_compute", link);
    const binary = process.env.COMPUTE_BINARY!;
    const controller = spawn(binary, ["serve"], { cwd: src, env, stdio: "ignore" });
    const stopped = once(controller, "exit");
    t.after(async () => {
      if (controller.exitCode === null && !controller.signalCode) controller.kill();
      await stopped;
    });
    for (let i = 0; !existsSync(join(home, "controller")) && i < 200; i++) await delay(25);
    assert.ok(existsSync(join(home, "controller")));
    const local = new Client({ name: "independent-fleet-client", version: "1" });
    await local.connect(
      new StdioClientTransport({
        command: binary,
        args: ["mcp", "--here"],
        cwd: src,
        env: { ...env, PATH: process.env.PATH! },
      }),
    );
    t.after(() => local.close());
    const cli = async (...args: string[]) => {
      const result = await promisify(execFile)(process.env.COMPUTE_BINARY!, ["--json", ...args], {
        cwd: src,
        env,
        timeout: 45000,
      }).catch((e) => {
        if (e.code !== 7 && e.code !== 75) throw e;
        return e;
      });
      return JSON.parse(result.stdout);
    };
    const list = async () => (await cli("list")).computers.map((r: { id: string }) => r.id).sort();
    const desk = await outbound(t, installation, "desk");
    const { registration } = desk;
    await desk.manage({ kind: "register", registration });
    // An older helper must not gain access just because the owner upgraded.
    assert.deepEqual(await list(), ["fly-sprite", "local"]);
    const enable = (enabled: boolean) => p.operator("compute/authorize-fleet", { ...link, enabled });
    await assert.rejects(
      p.operator("compute/authorize-fleet", { ...link, target: "0".repeat(64), enabled: true }),
    );
    assert.deepEqual(await p.operator("compute/check-fleet", link), { ...link, enabled: false });
    assert.deepEqual(await enable(true), { ...link, enabled: true });
    const inventory = await call("weave_computers");
    assert.ok(Array.isArray(inventory?.computers));
    assert.deepEqual(await list(), [...inventory.computers.map((r) => r.id), "local"].sort());
    assert.equal((await cli("inspect", "desk")).computer.available, false);
    await assert.rejects(cli("exec", "desk", "--", "false"), /offline/);
    // No verifier next to this copy. A command can still run, but a
    // checkout must never be treated as a request for scratch.
    const legacyPath = join(home, "basic-connector");
    await copyFile(process.env.WEAVE_TEST_TREE_CLI!, legacyPath);
    const basic = desk.start(legacyPath);
    const connected = await desk.ready();
    const basicInfo = (await cli("inspect", "desk")).computer;
    assert.ok(basicInfo.available && !basicInfo.directories && !basicInfo.permissions.includes("files"));
    await assert.rejects(cli("exec", "desk", "--here", "--", "false"), /directory adapter/);
    assert.equal((await cli("exec", "desk", "--", "true")).info.exitCode, 0);
    const closed = once(basic, "exit");
    basic.kill();
    await closed;
    desk.start();
    await desk.ready(connected.lastConnected!);
    const d = (await cli("inspect", "desk")).computer;
    const mcpList = await local.callTool({ name: "compute_list", arguments: {} });
    assert.equal(mcpList.isError, undefined);
    const offered = (await cli("list")).computers;
    const caller = offered.find((c: { id: string }) => c.id === "local");
    assert.ok(caller.permissions.includes("terminal"));
    caller.permissions = caller.permissions.filter((p: string) => !["terminal", "control"].includes(p));
    assert.deepEqual(mcpList.structuredContent, { kind: "list", computers: offered });
    assert.equal(d.lifetime, "permanent");
    assert.equal(d.capabilities.os, registration.os);
    assert.equal(d.capabilities.arch, registration.arch);
    assert.ok(d.available && d.directories && d.permissions.includes("files"), JSON.stringify(d));
    const plain = await cli("exec", "desk", "--", "uname", "-sm");
    assert.equal(plain.info.exitCode, 0, JSON.stringify(plain));
    assert.equal(plain.files, undefined);
    const content = randomBytes(2100000);
    await writeFile(join(src, "large"), content);
    await writeFile(join(src, ".env"), "excluded");
    await writeFile(join(src, "input"), "original");
    const run = () =>
      cli(
        "exec",
        "desk",
        "--here",
        "--key",
        "with-files",
        "--script",
        'test ! -e .env && test "$(cat input)" = original && cp large result && echo one >> count && echo changed > input && exit 7',
      );
    const result = await run();
    assert.equal(result.info.exitCode, 7, JSON.stringify(result));
    assert.equal(result.files.state, "applied");
    assert.equal((await run()).info.id, result.info.id);
    assert.deepEqual(await readFile(join(src, "result")), content);
    assert.equal(await readFile(join(src, "input"), "utf8"), "changed\n");
    assert.equal(await readFile(join(src, "count"), "utf8"), "one\n");
    assert.equal(await readFile(join(src, ".env"), "utf8"), "excluded");
    const same = await cli("exec", "desk", "--here", "--", "test", "-e", "result");
    assert.equal(same.info.exitCode, 0, JSON.stringify(same));
    assert.equal(same.files.state, "unchanged");
    assert.equal(same.files.transferred, 0);
    const conflict = await local.callTool({
      name: "compute_exec",
      arguments: {
        key: "conflict",
        computer: "desk",
        here: true,
        script: "echo ran >> times; sleep 2; echo remote > input",
      },
    });
    assert.ok(!conflict.isError, JSON.stringify(conflict));
    const {
      info: { id },
    } = conflict.structuredContent as { info: { id: string } };
    for (let i = 0; i < 30; i++) {
      if ((await cli("status", id)).info.state === "running") break;
      await delay(75);
    }
    await writeFile(join(src, "input"), "concurrent");
    const retained = await cli("follow", id);
    assert.equal(retained.files.state, "conflict", JSON.stringify(retained));
    assert.equal(await readFile(join(src, "input"), "utf8"), "concurrent");
    controller.kill("SIGTERM");
    await stopped;
    await p.restart();
    await desk.ready();
    // Status, not list, is the first call on the restarted controller.
    const variant = (await cli("status", id)).files.variants[0];
    assert.equal(variant.path, "input");
    assert.equal((await cli("resume", id, "--remote", variant.id)).files.state, "applied");
    assert.equal(await readFile(join(src, "input"), "utf8"), "remote\n");
    assert.equal(await readFile(join(src, "times"), "utf8"), "ran\n");
    const history = await call("weave_commands");
    assert.ok(Array.isArray(history?.commands) && history.commands.length === 5);
    assert.ok(history.commands.every((r) => r.computer === "desk" && r.tree === null));
    assert.equal(f.launches, 0);
    assert.deepEqual(await enable(false), { ...link, enabled: false });
    assert.deepEqual(await list(), ["fly-sprite", "local"]);
    await assert.rejects(cli("exec", "desk", "--", "false"));
    await enable(true);
    await desk.manage({ kind: "unregister", id: registration.id, publicKey: registration.publicKey });
    assert.deepEqual(await list(), ["fly-sprite", "local"]);
    await json("compute", "unlink", grant.id, "--json");
    assert.equal((await cli("inspect", "fly-sprite")).computer.available, false);
    assert.deepEqual(await list(), ["local"]);
    await assert.rejects(enable(true));
    assert.deepEqual(await p.operator("compute/check-fleet", link), { ...link, enabled: false });
  },
);
test(
  "direct authority is per helper, exact machine and lease even under a single personal link",
  withCli,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p, f } = installation;
    const { call, grant } = await personalSession(t, p);
    await p.operator("compute/authorize", f.grant);
    const host = await outbound(t, installation, "builder");
    const { registration } = host;
    await host.manage({ kind: "register", registration });
    const identity = registrationDigest(registration);
    const install = async () => {
      const secret = randomBytes(32).toString("hex");
      const link = { request: proof(secret), target: target(f.grant) };
      await p.operator("compute/install-helper", link);
      await call("weave_link_compute", link);
      const send = async (lease: string, input: object, code: number, target?: string) => {
        const r = await fetch(p.origin + "/compute/direct", {
          method: "POST",
          headers: {
            "X-Compute-Lease": lease,
            "Content-Type": "application/json",
            "X-Compute-Target": link.target,
            Authorization: "Bearer " + secret,
            ...(target ? { "X-Compute-Registration": target } : {}),
          },
          body: JSON.stringify(input),
        });
        assert.equal(r.status, code);
        return code === 200 ? await r.json() : null;
      };
      return { link, send };
    };
    const { link, send } = await install();
    const other = await install();
    const ticket = randomUUID();
    const reserve = { kind: "reserve", id: registration.id, maxRuntimeMs: grant.policy.maxSeconds * 1000 };
    await send(ticket, reserve, 403, identity);
    await p.operator("compute/authorize-fleet", { ...link, enabled: true });
    await other.send(ticket, reserve, 403, identity);
    await send(ticket, reserve, 403, "1".repeat(64));
    await send(ticket, { ...reserve, id: "fly-sprite" }, 403, identity);
    await send(ticket, { ...reserve, directory: "/tmp" }, 403, identity);
    assert.deepEqual(await send(ticket, reserve, 200, identity), { reserved: false });
    host.start();
    await host.ready();
    assert.deepEqual(await send(ticket, reserve, 200, identity), { reserved: true });
    const launch = { kind: "start", command: "exit 91", launch: randomUUID() };
    await send(ticket, launch, 403);
    await send(ticket, { ...launch, directory: "1".repeat(64) }, 403, identity);
    await p.operator("compute/authorize-fleet", { ...link, enabled: false });
    await send(ticket, launch, 403, identity);
    await p.operator("compute/authorize-fleet", { ...link, enabled: true });
    await send(ticket, { kind: "release" }, 200, identity);
    await send(ticket, launch, 403, identity);
    assert.deepEqual((await call("weave_commands"))?.commands, []);
    assert.equal(f.launches, 0);
  },
);
test(
  "direct relay through a personal link returns exit 7 and the original files once",
  relayOptions,
  async (t) => {
    const { p, f, status } = await fixture(t, true, false, true);
    const { call, json, grant } = await personalSession(t, p);
    await p.operator("compute/authorize", f.grant);
    const home = join(f.disk, "owner"),
      src = join(f.disk, "checkout");
    for (const dir of [home, src]) await mkdir(dir, { mode: 0o700 });
    const options = { binary: process.env.PANDOFS_ATTACH!, trustedLocal: true };
    await writeFile(
      join(home, "config.json"),
      JSON.stringify({
        computers: [{ kind: "local", id: "local" }],
        workspace: { module: process.env.DIRECT_MODULE, options },
      }),
      { mode: 0o600 },
    );
    const targetId = target(f.grant);
    const install = (...args: string[]) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [join(import.meta.dirname, "../../scripts/weave-compute-link.mjs"), ...args],
          { env: { COMPUTE_HOME: home }, encoding: "utf8" },
        ),
      );
    const request = install("install", p.origin, targetId);
    assert.deepEqual(install(), request);
    const token = await readFile(join(home, "managed.key"), "utf8");
    const req = { request: proof(token), target: targetId };
    assert.deepEqual(request, {
      origin: p.origin,
      computer: "fly-sprite",
      tool: "weave_link_compute",
      arguments: req,
    });
    const url = p.origin + "/compute/direct";
    const headers = {
      Authorization: "Bearer " + token,
      "X-Compute-Target": targetId,
      "X-Compute-Lease": randomUUID(),
      "Content-Type": "application/json",
    };
    const reserve = JSON.stringify({
      kind: "reserve",
      id: "fly-sprite",
      monthlyLimitMicros: 5000000,
      maxRuntimeMs: 3600000,
      uid: 23456,
      gid: 23456,
    });
    const attempt = () => fetch(url, { method: "POST", headers, body: reserve });
    assert.equal((await attempt()).status, 403);
    await call("weave_link_compute", { ...req, target: "f".repeat(64) }, true);
    await call("weave_link_compute", req, true);
    await p.operator("compute/install-helper", req);
    await call("weave_link_compute", { ...req, request: "e".repeat(64) }, true);
    assert.equal((await call("weave_link_compute", req))?.linked, true);
    assert.equal((await call("weave_link_compute", req))?.linked, true);
    assert.equal(f.launches, 0);
    await writeFile(join(src, "project"), f.source);
    await writeFile(join(src, ".env"), "EXCLUDED");
    const body = randomBytes(1200000);
    await writeFile(join(src, "file"), body);
    let handed = false;
    let interrupted: { ref: string; data: Buffer } | undefined;
    let recovered = false;
    f.verifyDirectory = (ref, data) => {
      const n = data.indexOf(10);
      const q = JSON.parse(data.subarray(0, n).toString());
      if (!interrupted) {
        assert.equal(q.kind, "offer");
        interrupted = { ref, data };
        return null;
      }
      if (!recovered) {
        assert.deepEqual({ ref, data }, interrupted);
        recovered = true;
      }
      const dir = join(f.disk, "compute-" + ref, "work");
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      assert.equal(q.side, "right");
      // The unprivileged fixture verifies the same root. Linux separately
      // runs the real UID handover and protected entry point.
      const hand = q.kind === "handover";
      if (hand) {
        assert.equal(q.uid, 23456);
        assert.equal(q.gid, 23456);
        delete q.uid;
        delete q.gid;
        q.kind = "verify";
        handed = true;
      }
      const a = spawnSync(options.binary, [realpathSync(dir), realpathSync(dir) + "-journal"], {
        env: {},
        input: Buffer.concat([Buffer.from(JSON.stringify(q) + "\n"), data.subarray(n + 1)]),
        maxBuffer: 8 << 20,
      });
      assert.equal(a.status, 0, a.stderr.toString());
      return hand
        ? Buffer.from(
            JSON.stringify({ ...JSON.parse(a.stdout.toString()), ownership: { uid: 23456, gid: 23456 } }) +
              "\n",
          )
        : a.stdout;
    };
    f.run = (dir) => {
      assert.ok(handed);
      assert.equal(existsSync(join(dir, ".env")), false);
      assert.deepEqual(readFileSync(join(dir, "file")), body);
      writeFileSync(join(dir, "result"), body);
    };
    const cliAt = async (cwd: string, ...args: string[]) => {
      const result = await promisify(execFile)(process.env.COMPUTE_BINARY!, ["--json", ...args], {
        cwd,
        env: { PATH: process.env.PATH, HOME: home, COMPUTE_HOME: home },
        timeout: 45000,
      }).catch((e) => {
        if (e.code !== 7) throw e;
        return e;
      });
      return JSON.parse(result.stdout);
    };
    const cli = (...args: string[]) => cliAt(src, ...args);
    const launch = () => cli("exec", "fly-sprite", "--here", "--key", "relay-command", "--script", command);
    const r = await launch();
    assert.equal(r.info.exitCode, 7, JSON.stringify([r, f.events, f.bad]));
    assert.ok(recovered);
    assert.equal(r.files.state, "applied");
    assert.equal(r.info.revision, null);
    assert.equal((await launch()).info.id, r.info.id);
    assert.equal(f.launches, 1);
    assert.deepEqual(f.bad, []);
    assert.equal(f.phase, "cold");
    assert.equal((await status()).state, "ready");
    assert.equal(await readFile(join(src, "project"), "utf8"), "result\n");
    assert.deepEqual(await readFile(join(src, "result")), body);
    assert.equal(await readFile(join(src, ".env"), "utf8"), "EXCLUDED");
    const history = await call("weave_commands");
    assert.ok(Array.isArray(history?.commands) && history.commands.length === 1);
    assert.equal(history.commands[0].exitCode, 7);
    const inspect = async () => (await cli("inspect", "fly-sprite")).computer.available;
    assert.equal(await inspect(), true);
    f.delay = true;
    f.source = "result\n";
    const held = await cli("exec", "fly-sprite", "--here", "--detach", "--key", "hold", "--script", command);
    for (let i = 0; i < 80 && f.launches < 2; i++) await new Promise((r) => setTimeout(r, 75));
    assert.equal(f.launches, 2);
    const follower = await cli(
      "exec",
      "fly-sprite",
      "--here",
      "--detach",
      "--key",
      "follower",
      "--script",
      command,
    );
    const other = await cli("exec", "fly-sprite", "--key", "independent", "--script", "uname -sm");
    assert.equal(other.info.exitCode, 0);
    assert.equal(f.phase, "running");
    assert.equal(f.launches, 3);
    assert.equal((await cli("status", follower.info.id)).info.state, "queued");
    assert.equal((await cli("status", held.info.id)).info.state, "running");
    // This independent return must be observed while the first command
    // is still running and its second writer is queued.
    const finishHeld = f.release,
      heldWork = f.work;
    const otherSource = join(f.disk, "second-checkout");
    await mkdir(otherSource, { mode: 0o700 });
    const originalRun = f.run;
    await writeFile(join(otherSource, "project"), f.source);
    f.delay = false;
    f.work = "";
    f.run = (dir) => {
      assert.notEqual(dir, heldWork);
      assert.equal(existsSync(join(dir, "file")), false);
      writeFileSync(join(dir, "unique"), "second");
    };
    const independent = await cliAt(
      otherSource,
      "exec",
      "fly-sprite",
      "--here",
      "--key",
      "other-root",
      "--script",
      command,
    );
    assert.equal(independent.info.exitCode, 7);
    assert.equal(independent.files.state, "applied");
    assert.equal(await readFile(join(otherSource, "unique"), "utf8"), "second");
    assert.equal(existsSync(join(src, "unique")), false);
    assert.equal((await cli("status", follower.info.id)).info.state, "queued");
    assert.equal((await cli("status", held.info.id)).info.state, "running");
    assert.equal(f.phase, "running");
    f.work = heldWork;
    f.run = originalRun;
    finishHeld();
    for (let i = 0; i < 100 && (await status()).state !== "ready"; i++)
      await new Promise((r) => setTimeout(r, 90));
    let settled = false;
    for (let i = 0; i < 90; i++) {
      const r = await cli("status", follower.info.id);
      if (r.info.state === "failed" && r.info.exitCode === 7) {
        settled = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 75));
    }
    assert.ok(settled);
    assert.equal(f.launches, 5);
    assert.equal(f.phase, "cold");
    await json("compute", "unlink", grant.id, "--json");
    assert.equal((await attempt()).status, 403);
    assert.equal(await inspect(), false);
  },
);

const withSync = { ...withCli, skip: withCli.skip || process.env.WEAVE_TEST_SYNC !== "1", timeout: 150_000 };

test(
  "a Git round trip returns a failed command's edits, preserves staging and reuses returned files",
  withSync,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p } = installation;
    const { call, sdk } = await personalSession(t, p);
    const { instructions, descriptions } = await discovery(sdk);
    assert.match(instructions, /weave_worktree_run/);
    assert.match(descriptions.get("weave_worktree_run")!, /weave projects run/);
    const tool = (await sdk.listTools()).tools.find((entry) => entry.name === "weave_worktree_run")!;
    assert.match(JSON.stringify(tool.inputSchema.properties?.request), /weave projects run/);
    const { root, other, git, prepareRun, resume, roundTrip, snapshot, prepare } = await gitWorktree(
      t,
      p.origin,
    );
    const before = await snapshot();
    const host = await outbound(t, installation, "builder");
    await host.manage({ kind: "register", registration: host.registration });
    host.start();
    await host.ready();
    const { request } = await prepareRun();
    assert.equal((await prepareRun()).request, request);
    await assert.rejects(prepare(), /existing worktree run/);
    await assert.rejects(resume(request), /denied/);
    await call("weave_publish", { request });
    await assert.rejects(resume(request), /denied/);
    await assert.rejects(roundTrip(["--request", request], 0, other), /Prepare this Git worktree/);
    const auth = {
      request,
      computer: "builder",
      command: "./build.sh && printf changed >input && chmod +x report && rm build.sh && exit 7",
    };
    await call("weave_worktree_run", { ...auth, tree: "working" }, true);
    await call("weave_worktree_run", auth);
    await call("weave_worktree_run", { ...auth, command: "echo other" }, true);
    await call("weave_worktree_run", { ...auth, computer: "fly-sprite" }, true);
    const first = await resume(request, 1);
    assert.equal(first.kind, "completed", JSON.stringify(first));
    const progress = await call("weave_worktree_status", { request });
    assert.equal(progress?.phase, "applied");
    assert.deepEqual(progress?.command, {
      id: first.id,
      state: "failed",
      revision: 2,
      published: 3,
      exitCode: 7,
    });
    assert.doesNotMatch(JSON.stringify(progress), /build.sh|dirty|report|input|private-name/);
    assert.equal(first.info.exitCode, 7);
    assert.equal(first.output.map((line: { text: string }) => line.text).join(""), "dirty");
    assert.equal(first.info.revision, 2);
    assert.equal(first.applied.revision, first.info.published);
    assert.equal(first.applied.revision, 3);
    assert.equal(await readFile(join(root, "input"), "utf8"), "changed");
    assert.equal(await readFile(join(root, "report"), "utf8"), "dirty");
    assert.match(await git(root, "status", "--porcelain"), / D build.sh/);
    assert.match(await git(root, "status", "--porcelain"), /\?\? report/);
    const after = await snapshot();
    assert.deepEqual(after.index, before.index);
    assert.equal(after.head, before.head);
    assert.deepEqual(await resume(request, 1), first);
    await assert.rejects(resume(request, 0, "--discard"), /already completed/);
    assert.equal((await call("weave_commands"))?.commands instanceof Array, true);
    const second = await prepareRun();
    assert.notEqual(second.request, request);
    await writeFile(join(root, "report"), "revised");
    await writeFile(join(root, "unrelated"), "never send");
    await call("weave_worktree_run", {
      request: second.request,
      computer: "builder",
      command:
        'test ! -e unrelated && test -x report && test "$(cat report)" = revised && printf final >>report',
    });
    const last = await resume(second.request);
    assert.equal(last.tree, first.tree);
    assert.equal(last.input.revision, 4);
    assert.equal(await readFile(join(root, "report"), "utf8"), "revisedfinal");
    assert.deepEqual((await snapshot()).index, before.index);
    assert.equal(((await call("weave_commands"))?.commands as unknown[]).length, 2);
  },
);

async function gitSprite(t: TestContext, dropReply = false) {
  const { p, f } = await fixture(t, true, false, true, dropReply ? loseLaunch : undefined);
  const link = await personalSession(t, p);
  const local = await gitWorktree(t, p.origin);
  await writeFile(join(local.root, "project"), "original");
  await local.git(local.root, "add", "project");
  await p.operator("compute/authorize", f.grant);
  const { request } = await local.prepareRun();
  const spec = { request, command, computer: "fly-sprite" };
  await link.call("weave_worktree_run", spec);
  return { p, f, link, local, spec };
}

test(
  "the same Computer keeps two identical Projects and their private paths separate",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call } = await personalSession(t, p);
    const first = await gitWorktree(t, p.origin);
    const second = await gitWorktree(t, p.origin);
    await p.operator("compute/authorize", f.grant);
    const run = async (client: typeof first, label: string, prior?: string) => {
      if (!prior) {
        await writeFile(join(client.root, "project"), "original");
        await client.git(client.root, "add", "--", "project");
      }
      const { request } = await client.prepareRun();
      await call("weave_worktree_run", { request, command, computer: "fly-sprite" });
      f.transfers.length = 0;
      f.source = prior ? "result\n" : "original";
      f.work = prior ?? "";
      f.run = (folder) => {
        const hidden = join(folder, ".env");
        if (prior) assert.equal(readFileSync(hidden, "utf8"), label);
        else {
          assert.equal(existsSync(hidden), false);
          writeFileSync(hidden, label);
        }
      };
      const result = await client.resume(request, 1);
      assert.equal(result.info?.exitCode, 7, JSON.stringify(result));
      assert.equal(await readFile(join(client.root, ".env"), "utf8"), "SYNTHETIC_PRIVATE");
      assert.equal(
        f.transfers.some((r) => r.kind === "manifest"),
        !prior,
      );
      return { directory: f.work, tree: result.tree };
    };
    const a = await run(first, "a");
    const b = await run(second, "b");
    assert.notEqual(a.tree, b.tree);
    assert.notEqual(a.directory, b.directory);
    assert.deepEqual(await run(first, "a", a.directory), a);
    assert.equal(f.launches, 3);
  },
);

test(
  "a trusted checkout reuses its Computer through restart and applies just one changed file",
  { ...withSync, timeout: 270_000 },
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const link = await personalSession(t, p);
    const { root, git, snapshot, prepareRun, resume, observations } = await gitWorktree(t, p.origin);
    const large = process.env.WEAVE_TEST_ATTACHMENT === "1";
    const folder = join(root, "fixture");
    if (large) generate(folder);
    else {
      await mkdir(folder);
      for (let i = 0; i < 1100; i++) writeFileSync(join(folder, "π-" + i), "sample-" + i);
    }
    await writeFile(join(root, "project"), "original");
    await git(root, "add", "--", "fixture", "project");
    const before = await snapshot();
    await p.operator("compute/authorize", f.grant);
    const input = large ? "fixture/area-000/group-000/module-00000.bin" : "fixture/π-1088";
    const file = join(root, input);
    const source = await readFile(file);
    let call = link.call;
    for (const mode of ["cold", "unchanged", "edited"]) {
      const edited = mode === "edited";
      if (edited) await writeFile(file, "local edit");
      f.run = (work) => {
        const attached = join(work, input);
        assert.deepEqual(readFileSync(attached), edited ? Buffer.from("local edit") : source);
        if (edited) writeFileSync(attached, "from the Sprite");
      };
      f.transfers.length = 0;
      const { request } = await prepareRun();
      await call("weave_worktree_run", { request, command, computer: "fly-sprite" });
      const completed = await resume(request, 1, "--progress", "json");
      assert.equal(completed.info?.exitCode, 7, JSON.stringify(completed));
      assert.equal(completed.applied.revision, edited ? 5 : 3);
      const scans = observations.at(-1)?.value.local as Record<string, number>;
      assert.ok(scans.scans >= 2, JSON.stringify(scans));
      assert.doesNotMatch(JSON.stringify(observations), /anchor|π-|module-|\.env|\.git/);
      if (mode === "unchanged" && scans.reusedFiles) assert.equal(scans.hashedBytes, 0);
      const measure = (name: string) => f.transfers.filter((r) => r.kind === name);
      const manifests = measure("manifest");
      const patches = measure("overlay");
      const bytes = measure("write").reduce((a, b) => a + b.bytes, 0);
      const entries = manifests.reduce((a, b) => a + b.entries, 0);
      if (mode === "cold") {
        assert.equal(entries, (large ? fileCount : 1100) + 4);
        assert.ok(manifests.length < Math.ceil(entries / 512));
        assert.ok(bytes >= (large ? byteCount : 8000));
      } else {
        assert.equal(entries, 0);
        assert.equal(bytes, edited ? 10 : 0);
      }
      assert.deepEqual(
        patches.map((r) => r.entries),
        edited ? [1] : [],
      );
      assert.deepEqual(await readFile(file), edited ? Buffer.from("from the Sprite") : source);
      assert.deepEqual((await snapshot()).index, before.index);
      if (large)
        t.diagnostic(
          JSON.stringify({
            mode,
            entries,
            patches,
            bytes,
            scans,
            phases: observations.filter((o, i) => observations[i - 1]?.value.phase !== o.value.phase),
          }),
        );
      assert.deepEqual(await resume(request, 1), completed);
      if (mode === "cold") {
        f.source = "result\n";
        await p.restart();
        call = (await session(t, p.origin, link.creds.access_token)).call;
      }
    }
    assert.equal(f.launches, 3);
    assert.equal(f.phase, "cold");
  },
);

test(
  "a Git round trip isolates overlapping Sprite and local saves until an exact resolution",
  withSync,
  async (t) => {
    const { f, local, spec } = await gitSprite(t);
    const { root, snapshot, resume } = local;
    const before = await snapshot();
    f.run = () => writeFileSync(join(root, "project"), "local save");
    const conflict = await resume(spec.request, 1);
    assert.equal(conflict.phase, "after", JSON.stringify(conflict));
    assert.equal(conflict.info.exitCode, 7);
    assert.equal(conflict.sync, "conflict");
    assert.equal(conflict.conflicts[0].path, "project");
    assert.equal(await readFile(join(root, "project"), "utf8"), "local save");
    const id = conflict.conflicts[0].id;
    await writeFile(join(root, "project"), "even newer save");
    await assert.rejects(resume(spec.request, 1, "--resolve", id, "--take", "remote"), /stale or unknown/);
    const newer = await resume(spec.request, 1);
    assert.notEqual(newer.conflicts[0].id, id);
    const receipt = await resume(spec.request, 1, "--resolve", newer.conflicts[0].id, "--take", "local");
    assert.equal(receipt.sync, "clean");
    assert.equal(receipt.info.published, 3);
    assert.equal(receipt.applied.revision, 4);
    assert.equal(await readFile(join(root, "project"), "utf8"), "even newer save");
    assert.deepEqual((await snapshot()).index, before.index);
    assert.equal(f.launches, 1);
  },
);

test(
  "a Git round trip recovers a lost Sprite reply after restart, preserving independent local edits",
  withSync,
  async (t) => {
    const { p, f, local, spec, link } = await gitSprite(t, true);
    const { root, resume, prepareRun, git } = local;
    await assert.rejects(resume(spec.request), /Could not confirm/);
    assert.equal(f.launches, 1);
    assert.equal((await prepareRun()).request, spec.request);
    await assert.rejects(resume(spec.request, 0, "--discard"), /Cannot rule out/);
    assert.equal(await readFile(join(root, "project"), "utf8"), "original");
    await p.restart(3600_000);
    await assert.rejects(resume(spec.request), /denied or expired/);
    const creds = await tokens(await link.auth.refresh(link.creds.refresh_token));
    const again = await session(t, p.origin, creds.access_token);
    await again.call("weave_worktree_run", { ...spec, command: "whoami" }, true);
    await again.call("weave_worktree_run", spec);
    await git(root, "switch", "-c", "different");
    await assert.rejects(resume(spec.request), /original branch/);
    await git(root, "switch", "feature");
    await writeFile(join(root, "input"), "my concurrent edit");
    const recovered = await resume(spec.request, 1);
    assert.equal(recovered.kind, "completed", JSON.stringify(recovered));
    assert.equal(recovered.applied.revision, 4);
    assert.equal(await readFile(join(root, "project"), "utf8"), "result\n");
    assert.equal(await readFile(join(root, "input"), "utf8"), "my concurrent edit");
    assert.equal(f.launches, 1);
  },
);

test("a Git round trip stops before launch on revocation", withSync, async (t) => {
  const { f, local, link, spec } = await gitSprite(t);
  await link.json("compute", "unlink", link.grant.id, "--json");
  await assert.rejects(local.resume(spec.request), /denied or expired/);
  assert.equal(f.launches, 0);
});

test(
  "a Git round trip preserves an untracked collision and resumes the published result",
  withSync,
  async (t) => {
    const { f, local, spec } = await gitSprite(t);
    const { root, resume } = local;
    f.run = (work) => writeFileSync(join(work, "extra"), "remote");
    await assert.rejects(resume(spec.request, 1), /remote path is local-only: "extra"/);
    assert.equal(await readFile(join(root, "extra"), "utf8"), "untracked");
    assert.equal(f.launches, 1);
    await rename(join(root, "extra"), join(root, "saved"));
    const result = await resume(spec.request, 1);
    assert.equal(result.kind, "completed");
    assert.equal(await readFile(join(root, "extra"), "utf8"), "remote");
    assert.equal(await readFile(join(root, "saved"), "utf8"), "untracked");
    assert.equal(f.launches, 1);
  },
);

test(
  "a Git round trip recovers a lost upload, blocks competing edits before launch and returns multi-part bytes",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, loseReplies);
    const { call } = await personalSession(t, p);
    const { prepareRun, resume, root, git } = await gitWorktree(t, p.origin);
    await p.operator("compute/authorize", f.grant);
    await writeFile(join(root, "project"), "original");
    await git(root, "add", "project");
    const { request } = await prepareRun();
    await call("weave_worktree_run", { request, computer: "fly-sprite", command });
    await assert.rejects(resume(request), /Could not confirm/);
    await assert.rejects(resume(request), /Could not confirm/);
    assert.equal(f.launches, 0);
    const projects = (await call("weave_projects"))?.projects as { id: string }[];
    const project = projects[1].id;
    const base = (await call("weave_tree", { project }))?.head as { revision: number };
    assert.equal(base.revision, 2);
    await call("weave_write", { base, key: "overlap", project, path: "input", data: "new remote" });
    await writeFile(join(root, "input"), "new local");
    await p.restart();
    const conflict = await resume(request, 1);
    assert.equal(conflict.phase, "before", JSON.stringify(conflict));
    assert.equal(conflict.conflicts[0].path, "input");
    assert.equal(f.launches, 0);
    const bytes = Buffer.alloc((4 << 20) + 17, 0xf8);
    f.run = (work) => writeFileSync(join(work, "binary"), bytes);
    const result = await resume(request, 1, "--resolve", conflict.conflicts[0].id, "--take", "remote");
    assert.equal(result.kind, "completed", JSON.stringify(result));
    assert.equal(await readFile(join(root, "input"), "utf8"), "new remote");
    assert.deepEqual(await readFile(join(root, "binary")), bytes);
    assert.equal(f.launches, 1);
  },
);

test(
  "a Git round trip can discard a preparation or retire a key on an unavailable Computer",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call } = await personalSession(t, p);
    const { prepareRun, resume, snapshot } = await gitWorktree(t, p.origin);
    const before = await snapshot();
    const unused = await prepareRun();
    assert.equal((await resume(unused.request, 0, "--discard")).kind, "discarded");
    const { request } = await prepareRun();
    assert.notEqual(unused.request, request);
    await call("weave_worktree_run", { request, computer: "offline", command });
    assert.equal((await resume(request, 1)).phase, "launch");
    assert.equal((await resume(request, 0, "--discard")).kind, "discarded");
    assert.notEqual((await prepareRun()).request, request);
    await assert.rejects(resume(request), /original worktree/);
    assert.deepEqual(await snapshot(), before);
    assert.equal(f.launches, 0);
  },
);

test(
  "a Git round trip uses the original upload receipt to pull newer files before launch",
  withSync,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p } = installation;
    const { call } = await personalSession(t, p);
    const { prepare, publish, prepareRun, resume, snapshot, root } = await gitWorktree(t, p.origin);
    const host = await outbound(t, installation, "builder");
    await host.manage({ kind: "register", registration: host.registration });
    host.start();
    await host.ready();
    const first = await prepare();
    await call("weave_publish", { request: first.request });
    const imported = await publish(first.request);
    const project = imported.tree;
    const before = await snapshot();
    const file = await call("weave_write", {
      project,
      base: (await call("weave_tree", { project }))?.head,
      key: "prior",
      path: "prior",
      data: "remote edit",
    });
    assert.equal(file?.kind, "saved");
    const { request } = await prepareRun();
    await call("weave_worktree_run", {
      request,
      computer: "builder",
      command: "test \"$(cat prior)\" = 'remote edit' && printf changed >>prior",
    });
    const receipt = await resume(request);
    assert.equal(receipt.tree, project);
    assert.equal(receipt.input.revision, 3);
    assert.equal(await readFile(join(root, "prior"), "utf8"), "remote editchanged");
    assert.deepEqual((await snapshot()).index, before.index);
  },
);

test(
  "a Git round trip upgrades local edits after an upload without changing the Project",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call } = await personalSession(t, p);
    const { prepare, publish, prepareRun, resume, snapshot, root, git } = await gitWorktree(t, p.origin);
    await writeFile(join(root, "project"), "original");
    await git(root, "add", "project");
    await p.operator("compute/authorize", f.grant);
    const first = await prepare();
    await call("weave_publish", { request: first.request });
    const imported = await publish(first.request);
    await writeFile(join(root, "input"), "after publication");
    const before = await snapshot();
    const { request } = await prepareRun();
    await call("weave_worktree_run", { request, computer: "fly-sprite", command });
    const receipt = await resume(request, 1);
    assert.equal(receipt.tree, imported.tree);
    assert.equal(receipt.input.revision, 3);
    assert.equal(await readFile(join(root, "project"), "utf8"), "result\n");
    const file = await call("weave_read", { project: imported.tree, base: receipt.applied, path: "input" });
    assert.equal(file?.data, "after publication");
    assert.deepEqual((await snapshot()).index, before.index);
  },
);

for (const mode of ["publish", "run", "run-then-publish"])
  test(
    `a worktree ${mode} reuses renamed regular and split files at the pinned head`,
    withSync,
    async (t) => {
      const { p, f } = await fixture(t, true, false, true, renames());
      const { call } = await personalSession(t, p);
      const { root, git, prepare, publish, prepareRun, resume, observations } = await gitWorktree(
        t,
        p.origin,
      );
      const send = async (renamed = false) => {
        if (mode === "publish" || (mode === "run-then-publish" && renamed)) {
          const { request } = await prepare();
          await call("weave_publish", { request });
          return (await publish(request)).tree;
        }
        const { request } = await prepareRun();
        await call("weave_worktree_run", { request, computer: "offline", command });
        const r = await resume(request, 1, "--progress", "json");
        assert.equal(r.phase, "launch");
        const info = await call("weave_worktree_status", { request });
        const wire = observations.find((o) => o.value.phase === "launch")!.value.wire as Record<
          string,
          number
        >;
        if (renamed) assert.ok(wire.requestBytes < 16384);
        await resume(request, 0, "--discard");
        return info?.project;
      };
      const big = Buffer.alloc((4 << 20) + 9, 42);
      await writeFile(join(root, "large"), big);
      await git(root, "add", "large");
      const project = await send();
      assert.ok(project);
      await git(root, "mv", "input", "moved");
      await git(root, "mv", "large", "moved-large");
      assert.equal(await send(true), project);
      const current = await call("weave_tree", { project });
      const base = current?.head as { revision: number };
      assert.equal(base.revision, 3);
      assert.equal((await call("weave_read", { project, base, path: "moved" }))?.data, "dirty");
      const entries = (await call("weave_list", { project, base }))?.items as {
        path: string;
        size: number;
      }[];
      assert.equal(entries.find((e) => e.path === "moved-large")?.size, big.length);
      assert.ok(!entries.some((e) => e.path === "input" || e.path === "large"));
      assert.equal(f.launches, 0);
    },
  );

test("a helper can still send and receive legacy JSON pages without reuse", withSync, async (t) => {
  const { p, f } = await fixture(t, true, false, true, legacyTransfer);
  const { call } = await personalSession(t, p);
  const { root, git, prepareRun, resume, observations } = await gitWorktree(t, p.origin);
  const transfer = async () => {
    const { request } = await prepareRun();
    await call("weave_worktree_run", { request, computer: "offline", command });
    const r = await resume(request, 1, "--progress", "json");
    assert.equal(r.phase, "launch");
    const wire = observations.find((o) => o.value.phase === "launch")!.value.wire as Record<string, number>;
    assert.equal(wire.binaryRequests, 0);
    assert.equal(wire.binaryResponses, 0);
    await resume(request, 0, "--discard");
    return (await call("weave_worktree_status", { request }))?.project;
  };
  const project = await transfer();
  assert.ok(project);
  const { head } = (await call("weave_tree", { project }))!;
  await call("weave_write", { project, base: head, path: "remote", data: "received", key: "remote" });
  await git(root, "mv", "input", "other");
  assert.equal(await transfer(), project);
  assert.equal(await readFile(join(root, "remote"), "utf8"), "received");
  assert.equal(f.launches, 0);
});

test("a packed worktree recovers a lost pack across both process restarts", withSync, async (t) => {
  const { p, f } = await fixture(t, true, false, true, losePack);
  const { call, auth, creds, sdk } = await personalSession(t, p);
  const status = (await sdk.listTools()).tools.find((tool) => tool.name === "weave_worktree_status");
  assert.equal(status?.annotations?.readOnlyHint, true);
  const { root, git, prepareRun, resume, observations } = await gitWorktree(t, p.origin);
  for (let n = 0; n < 2100; n++) writeFileSync(join(root, "entry-" + n), "entry " + n);
  await git(root, "add", "--", "entry-*");
  const { request } = await prepareRun();
  const spec = { request, computer: "offline", command };
  await call("weave_worktree_status", { request }, true);
  await call("weave_worktree_run", spec);
  await assert.rejects(resume(request, 1, "--progress", "json"), /confirm the transfer/);
  assert.ok(observations.some((p) => p.value.completedFiles === 1024));
  const before = await call("weave_worktree_status", { request });
  assert.equal(before?.phase, "blocked");
  await p.restart(3600_000);
  const fresh = await tokens(await auth.refresh(creds.refresh_token));
  const again = await session(t, p.origin, fresh.access_token);
  const expired = await again.call("weave_worktree_status", { request });
  assert.equal(expired?.expired, true);
  assert.equal(expired?.expiresAt, before?.expiresAt);
  await again.call("weave_worktree_run", spec);
  const result = await resume(request, 1, "--progress", "json");
  assert.equal(result.phase, "launch");
  const upload = observations.filter((p) => p.value.phase === "upload").map((p) => p.value);
  assert.ok(Number(upload[0]?.resumedFiles) >= 1536, JSON.stringify(upload));
  assert.equal(upload.at(-1)?.completedFiles, 2103);
  assert.ok(!JSON.stringify(observations).includes("entry-"));
  const progress = await again.call("weave_worktree_status", { request });
  assert.equal(progress?.phase, "blocked");
  assert.equal(f.launches, 0);
});

test(
  "packed deletions recover lost batch and publication replies on the same request",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, loseDeleteReplies);
    const { call } = await personalSession(t, p);
    const { root, git, prepareRun, resume, observations, snapshot } = await gitWorktree(t, p.origin);
    const dir = join(root, "remove");
    await mkdir(dir);
    for (let i = 0; i < 2100; i++) writeFileSync(join(dir, "file-" + i), "data " + i);
    await git(root, "add", "--", "remove");
    const first = await prepareRun();
    const spec = { computer: "offline", command };
    await call("weave_worktree_run", { ...spec, request: first.request });
    assert.equal((await resume(first.request, 1)).phase, "launch");
    await resume(first.request, 0, "--discard");
    await rm(dir, { recursive: true });
    const before = await snapshot();
    const { request } = await prepareRun();
    await call("weave_worktree_run", { ...spec, request });
    await assert.rejects(resume(request, 1, "--progress", "json"), /confirm the transfer/);
    assert.equal((await prepareRun()).request, request);
    await assert.rejects(resume(request, 1, "--progress", "json"), /confirm the transfer/);
    const uploads = observations.filter((o) => o.value.phase === "upload");
    // The final partial page may also have finished during the fault.
    assert.ok([2048, 2100].includes(Number(uploads[0]?.value.resumedFiles)));
    assert.equal(uploads.at(-1)?.value.completedFiles, 2100);
    assert.equal(uploads.at(-1)?.value.completedBytes, 0);
    assert.equal((await resume(request, 1, "--progress", "json")).phase, "launch");
    assert.ok(!observations.some((o) => o.value.phase === "upload"));
    assert.deepEqual((await snapshot()).index, before.index);
    assert.equal(f.launches, 0);
  },
);

test(
  "one-way publication resumes after a lost packed reply without an engine or a second revision",
  withCli,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, losePack);
    const { call } = await personalSession(t, p);
    const { root, git, prepare, publish, helper, snapshot } = await gitWorktree(t, p.origin);
    for (let n = 0; n < 1800; n++) writeFileSync(join(root, "entry-" + n), "file " + n);
    await writeFile(join(root, "large"), Buffer.alloc((4 << 20) + 37, 0x42));
    await git(root, "add", "--", "entry-*", "large");
    const before = await snapshot();
    const { request } = await prepare();
    await call("weave_publish", { request });
    await assert.rejects(publish(request), /confirm the transfer/);
    const paused = await call("weave_worktree_status", { request });
    assert.equal(paused?.phase, "blocked");
    const result = await helper(root, "--request", request, "--progress", "json");
    assert.equal(result.revision, 2);
    assert.deepEqual(await publish(request), result);
    const finished = await call("weave_worktree_status", { request });
    assert.equal(finished?.phase, "published");
    assert.equal(finished?.mode, "publish");
    const counts = finished?.transfer as Record<string, number>;
    assert.equal(counts.completedFiles, 1804);
    assert.ok(counts.resumedFiles >= 1536);
    assert.equal(counts.completedBytes, counts.totalBytes);
    assert.equal(counts.completedBytes > 4 << 20, true);
    assert.deepEqual(await snapshot(), before);
    assert.equal(f.launches, 0);
  },
);

test(
  "one-way recovery fills the missing first pack without repeating its acknowledged sibling",
  withCli,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, packGap);
    const { call } = await personalSession(t, p);
    const { root, git, prepare, publish } = await gitWorktree(t, p.origin);
    for (let n = 0; n < 1024; n++) writeFileSync(join(root, "entry-" + n), "file " + n);
    await git(root, "add", "--", "entry-*");
    const { request } = await prepare();
    await call("weave_publish", { request });
    await assert.rejects(publish(request), /confirm the transfer/);
    assert.equal((await publish(request)).revision, 2);
    const status = await call("weave_worktree_status", { request });
    const counts = status?.transfer as Record<string, number>;
    assert.equal(counts.completedFiles, 1027);
    assert.ok([512, 515].includes(counts.resumedFiles));
    assert.equal(f.launches, 0);
  },
);

test("packed Project reads survive a failed archive, restart and a cold restore", withCli, async (t) => {
  let online!: () => void;
  let restore!: (pin: { revision: number; revisionId: string }) => void;
  const { p, f, ipad } = await fixture(t, true, false, true, (cfg) => {
    // Simulate a named repository whose archive cannot accept writes.
    // Later replace only the Tree namespace, keeping the real catalog and
    // paired devices. The recovery object has no access to the old SQLite.
    const modules = cfg.manifest!.modules;
    modules["production.mjs"] = modules["pilot.mjs"];
    modules["pilot.mjs"] = {
      type: "esm",
      contents: `
        import { Tree as Live } from "./production.mjs";
        export { default, Authority, Compute, Dispatcher, ModelGrant } from "./production.mjs";
        export class Tree extends Live {
          constructor(ctx,env) {
            const b=env.BUCKET;
            super(ctx,env.PAUSED ? {...env,BUCKET:{
              get:b.get.bind(b), list:b.list.bind(b),
              put:(key,...args)=>{
                if(key.startsWith("weave-projects/")) throw Error("Archive offline");
                return b.put(key,...args);
              }
            }} : env);
          }
        }
        export class RestoredTree extends Live {
          constructor(ctx,env) {
            super(ctx,env);
            ctx.blockConcurrencyWhile(async () => {
              if (await ctx.storage.get("tree-name")) throw Error("Expected a fresh Tree");
              await ctx.storage.put("last-confirmed",JSON.parse(env.PIN));
            });
          }
        }
      `,
    };
    cfg.env!.PAUSED = { type: "text", value: "1" };
    cfg.exports!.RestoredTree = { type: "durable-object", storage: "sqlite" };
    online = () => {
      delete cfg.env!.PAUSED;
    };
    restore = (pin) => {
      cfg.env!.PIN = { type: "text", value: JSON.stringify(pin) };
      cfg.env!.TREES = { type: "durable-object", worker: cfg.name, exportName: "RestoredTree" };
    };
  });
  const { call } = await personalSession(t, p);
  const { root, git, prepare, publish } = await gitWorktree(t, p.origin);
  const dir = join(root, "packed");
  await mkdir(dir);
  for (let i = 0; i < 530; i++) writeFileSync(join(dir, "item-" + i), "sample " + i);
  const split = Buffer.alloc((4 << 20) + 17, 0xab);
  await writeFile(join(dir, "split"), split);
  await git(root, "add", "--", "packed");
  const push = async () => {
    const { request } = await prepare();
    await call("weave_publish", { request });
    return publish(request);
  };
  const first = await push();
  const project = first.tree;
  assert.equal(first.revision, 2);
  await writeFile(join(root, "input"), "second");
  const next = await push();
  assert.equal(next.tree, project);
  assert.equal(next.revision, 3);
  assert.equal(next.changes, 1);
  const expected = { tree: project, revision: next.revision, revisionId: next.revisionId };
  const owner = (method: string, params?: object) => p.operator(method, { project, ...params });
  const read = async (revision: string, path: string, bytes: Buffer) => {
    const response = await fetch(p.origin + "/tree/file", {
      headers: ipad.downloadHeaders(path, revision, undefined, undefined, project),
      redirect: "error",
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("X-Weave-Revision"), revision);
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(bytes));
  };
  const history = async () => {
    assert.deepEqual(await owner("tree/status"), expected);
    await read(first.revisionId, "input", Buffer.from("dirty"));
    await read(next.revisionId, "input", Buffer.from("second"));
    await read(next.revisionId, "packed/item-520", Buffer.from("sample 520"));
    await read(next.revisionId, "packed/split", split);
  };
  const pending = flushResult.parse(await owner("tree/flush"));
  assert.equal(pending.archived, null);
  assert.ok(pending.pendingBytes > split.byteLength && pending.pendingObjects > 0);
  assert.equal(pending.error, "unavailable");
  const prefix = "weave-projects/" + project + "/tree/";
  const keys = async () =>
    (await (await p.runtime.getR2Bucket("BUCKET")).list({ prefix })).objects.map((o) => o.key);
  assert.deepEqual(await keys(), []);
  await p.restart();
  await history();
  assert.deepEqual(await keys(), []);
  online();
  await p.restart();
  assert.deepEqual(await flushArchive(owner, true), expected);
  assert.ok((await keys()).some((k) => k.startsWith(prefix + "private-v3-pack-")));
  restore({ revision: next.revision, revisionId: next.revisionId });
  await p.restart();
  await history();
  assert.equal(f.launches, 0);
});

for (const content of ["random", "source"] as const)
  test(
    `packed synthetic initial worktree benchmark (${content})`,
    {
      skip: withSync.skip || process.env.WEAVE_TEST_PACKED !== "1",
      timeout: 550000,
    },
    async (t) => {
      const { p, f } = await fixture(t, true, false, true);
      const { call } = await personalSession(t, p);
      const { root, git, prepareRun, resume, observations, prepare, publish } = await gitWorktree(
        t,
        p.origin,
      );
      await git(root, "rm", "-fq", "--", ".gitignore", "input", "obsolete", "build.sh");
      generate(join(root, "fixture"), content);
      await git(root, "add", "--", "fixture");
      const { request, selection } = await prepareRun();
      assert.equal(selection.tracked, fileCount);
      await call("weave_worktree_run", { request, computer: "offline", command });
      const result = await resume(request, 1, "--progress", "json");
      const milestones = observations.filter((o, i) => o.value.phase !== observations[i - 1]?.value.phase);
      t.diagnostic(JSON.stringify(milestones));
      const last = observations.filter((o) => o.value.phase === "upload").at(-1);
      assert.equal(last?.value.completedFiles, fileCount);
      assert.equal(last?.value.completedBytes, byteCount);
      const wire = milestones.find((o) => o.value.phase === "published")?.value.wire as Record<
        string,
        number
      >;
      assert.ok(wire.binaryRequests > 0);
      if (content === "random")
        assert.ok(wire.requestBytes >= byteCount && wire.requestBytes < byteCount * 1.1);
      else assert.ok(wire.requestBytes < byteCount / 3);
      assert.equal(result.phase, "launch");
      await resume(request, 0, "--discard");
      await writeFile(join(root, "fixture/area-000/group-000/module-00000.bin"), "one local edit");
      const next = await prepareRun();
      await call("weave_worktree_run", { request: next.request, computer: "offline", command });
      const edited = await resume(next.request, 1, "--progress", "json");
      assert.equal(edited.phase, "launch");
      const delta = observations.filter((o) => o.value.phase === "upload").at(-1);
      assert.equal(delta?.value.completedFiles, 1);
      assert.equal(delta?.value.completedBytes, 14);
      t.diagnostic(JSON.stringify({ incremental: observations }));
      await resume(next.request, 0, "--discard");
      const unchanged = await prepareRun();
      await call("weave_worktree_run", { request: unchanged.request, computer: "offline", command });
      assert.equal((await resume(unchanged.request, 1, "--progress", "json")).phase, "launch");
      assert.ok(!observations.some((o) => o.value.phase === "upload"));
      const warm = observations.find((o) => o.value.phase === "launch")?.value.wire as Record<string, number>;
      assert.equal(warm.binaryRequests, 0);
      assert.ok(warm.requestBytes < 16384 && warm.responseBytes < 16384);
      t.diagnostic(JSON.stringify({ unchanged: observations }));
      await resume(unchanged.request, 0, "--discard");
      if (content === "random") {
        for (const changes of [1, 0]) {
          if (changes)
            await writeFile(join(root, "fixture/area-000/group-000/module-00000.bin"), "publish change");
          const start = performance.now();
          const { request } = await prepare();
          const previewMs = Math.round(performance.now() - start);
          await call("weave_publish", { request });
          const accepted = performance.now();
          const receipt = await publish(request);
          assert.equal(receipt.changes, changes);
          assert.equal(receipt.revision, 4);
          t.diagnostic(
            JSON.stringify({
              oneWay: { changes, previewMs, authorizedMs: Math.round(performance.now() - accepted) },
            }),
          );
        }
      }
      assert.equal(f.launches, 0);
    },
  );

test("a worktree request only authorizes its own upload under a live personal link", withCli, async (t) => {
  const { p, f } = await fixture(t, true, false, true);
  const { sdk, call, json, grant, auth, creds } = await personalSession(t, p);
  const { instructions, descriptions } = await discovery(sdk);
  assert.match(instructions, /weave_publish/);
  assert.match(descriptions.get("weave_publish")!, /weave projects publish/);
  assert.ok(descriptions.get("weave_publish")!.includes(p.origin));
  assert.match(descriptions.get("weave_exec")!, /weave_publish/);
  assert.match(String((await call("weave_computers"))?.guidance), /weave_publish/);
  const proof = "1".repeat(64) + "." + "2".repeat(64);
  const request = createHash("sha256")
    .update(p.origin + " " + proof)
    .digest("hex");
  const post = (value: object, credential = proof, headers: Record<string, string> = {}) =>
    fetch(p.origin + "/mcp/worktree", {
      method: "POST",
      headers: {
        authorization: "WeaveWorktree " + credential,
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(value),
    });
  const open = { kind: "open", project: null };
  assert.equal((await post(open)).status, 403);
  await call("weave_publish", { request, project: "working" }, true);
  await call("weave_publish", { request, path: "/tmp/git" }, true);
  const authorized = await call("weave_publish", { request });
  assert.equal(authorized?.kind, "authorized");
  assert.ok(!JSON.stringify(authorized).includes(proof));
  assert.match(String(authorized?.next), /--request/);
  assert.equal((await post(open, request)).status, 403);
  assert.equal((await post(open, proof, { Origin: p.origin })).status, 404);
  assert.equal((await post(open, proof.replace(/^1/, "2"))).status, 403);
  assert.equal((await post({ ...open, project: "p-" + "a".repeat(20) })).status, 403);
  assert.deepEqual((await call("weave_projects"))?.projects, [{ id: "working", name: "Working Tree" }]);
  const opened = async () => {
    const r = await post(open);
    assert.equal(r.status, 200);
    return (
      (await r.json()) as { value: { project: string; base: { revision: number; revisionId: string } } }
    ).value;
  };
  const { project, base } = await opened();
  assert.match(project, /^p-[0-9a-f]{20}$/);
  assert.equal(base.revision, 1);
  assert.deepEqual(await opened(), { project, base });
  const binary = await post(open, proof, { Accept: "application/vnd.weave.page-v1" });
  assert.deepEqual(((await binary.json()) as { value: unknown }).value, { project, base, empty: true });
  assert.equal((await post({ project, request: { kind: "readFiles", base, requests: [] } })).status, 400);
  assert.equal(
    (
      await post({
        project,
        request: {
          kind: "stage",
          base,
          operation: "sync-" + "3".repeat(64),
          previous: null,
          changes: [{ kind: "delete", path: "foo" }],
        },
      })
    ).status,
    403,
  );
  assert.equal((await post({ project: "p-" + "f".repeat(20), request: { kind: "head" } })).status, 403);
  await p.restart(3600_000);
  assert.equal((await post(open)).status, 403);
  const fresh = await tokens(await auth.refresh(creds.refresh_token));
  const again = await session(t, p.origin, fresh.access_token);
  await again.call("weave_publish", { request });
  assert.deepEqual(await opened(), { project, base });
  await json("compute", "unlink", grant.id, "--json");
  assert.equal((await post(open)).status, 403);
  assert.deepEqual(f.events, []);
});

test(
  "the publication helper verifies Git selection again and rebuilds untrusted scan hints",
  withSync,
  async (t) => {
    const { p } = await fixture(t, true, false, true);
    const { root, home, inspected, git, snapshot, privateState } = await gitWorktree(t, p.origin);
    const before = await snapshot();
    const first = await inspected();
    const warm = await inspected();
    assert.deepEqual(warm.preview, first.preview);
    const { files, bytes } = first.preview.selection;
    assert.deepEqual(first.local, {
      scans: 1,
      hashedFiles: files,
      hashedBytes: bytes,
      reusedFiles: 0,
      reusedBytes: 0,
    });
    await privateState();
    const state = join(home, "weave/client/worktrees");
    const names = await readdir(state);
    const cache = join(
      state,
      names.find((n) => n.endsWith(".selection"))!,
      "private-tracking-v1",
    );
    const proof = names.find((n) => n.endsWith(".publish-proof"));
    // Other filesystems may only support a full read.
    if (proof) {
      assert.equal(warm.local.hashedFiles, 0);
      assert.equal(warm.local.reusedFiles, files);
      await writeFile(cache, "bad cache");
      assert.deepEqual((await inspected()).local, first.local);
      await writeFile(join(state, proof), "lost pin");
      assert.deepEqual((await inspected()).local, first.local);
    }
    assert.deepEqual(await inspected(true), first);
    assert.deepEqual(await inspected(), first);
    const input = join(root, "input");
    const original = await stat(input);
    await writeFile(input, "DirtY");
    await utimes(input, original.atime, original.mtime);
    const edited = await inspected();
    if (proof) assert.equal(edited.local.hashedBytes, 5);
    assert.notEqual(edited.preview.request, first.preview.request);
    assert.deepEqual((await inspected(true)).preview, edited.preview);
    assert.deepEqual((await snapshot()).index, before.index);
    await writeFile(join(root, "extra"), "still private");
    assert.deepEqual((await inspected()).preview, edited.preview);
    await git(root, "add", "--", "extra");
    const tracked = await inspected();
    assert.equal(tracked.preview.selection.files, files + 1);
    assert.notEqual(tracked.preview.request, edited.preview.request);
    await git(root, "rm", "--cached", "--", "extra");
    await rm(input);
    await symlink("extra", input);
    await assert.rejects(inspected(), /link/);
  },
);

test(
  "an unpaired Git clone publishes tracked edits and a separate linked worktree for named Compute",
  withCli,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p, f } = installation;
    const { call } = await personalSession(t, p);
    const { root, other, prepare, publish, snapshot, privateState, git } = await gitWorktree(t, p.origin);
    const before = await snapshot();
    const preview = await prepare();
    assert.equal(preview.selection.files, 3);
    assert.equal(preview.selection.missing, 1);
    assert.equal(preview.selection.untracked, 1);
    assert.deepEqual(await prepare(), preview);
    const { request } = preview;
    await assert.rejects(publish(request), /upload denied/);
    const authorize = async (id: string) => call("weave_publish", { request: id, name: "Same branch" });
    await authorize(request);
    const first = await publish(request);
    assert.equal(first.revision, 2);
    assert.equal(first.changes, 3);
    assert.deepEqual(await publish(request), first);
    assert.deepEqual(await snapshot(), before);
    await privateState();
    const second = await prepare(other);
    await authorize(second.request);
    await assert.rejects(publish(second.request, root), /latest request|Prepare the checkout/);
    const linked = await publish(second.request, other);
    assert.notEqual(first.tree, linked.tree);
    const readAt = async (project: string, revision: number, path: string) => {
      const view = await call("weave_tree", { project, revision });
      return (await call("weave_read", { project, base: view?.base, path }))?.data;
    };
    assert.equal(await readAt(linked.tree, linked.revision, "input"), "feature");
    assert.equal(await readAt(first.tree, first.revision, "input"), "dirty");
    assert.deepEqual(f.events, []);
    const host = await outbound(t, installation, "builder");
    await host.manage({ kind: "register", registration: host.registration });
    host.start();
    await host.ready();
    const result = await call("weave_exec", {
      tree: first.tree,
      revision: first.revision,
      computer: "builder",
      command: "./build.sh",
      key: "build",
      waitMs: 10000,
    });
    const info = result?.info as { exitCode: number; published: number };
    assert.equal(info.exitCode, 0, JSON.stringify(result));
    assert.equal(await readAt(first.tree, info.published, "report"), "dirty");
    assert.deepEqual(await snapshot(), before);
    await rm(join(root, "input"));
    await chmod(join(root, "build.sh"), 0o644);
    await writeFile(join(root, "large"), Buffer.alloc((4 << 20) + 1, 65));
    await git(root, "add", "large");
    const changed = await prepare();
    await authorize(changed.request);
    const receipt = await publish(changed.request);
    assert.equal(receipt.tree, first.tree);
    assert.equal(receipt.changes, 3);
    assert.equal(await readAt(first.tree, receipt.revision, "report"), "dirty");
    const head = await call("weave_tree", { project: first.tree });
    const page = await call("weave_list", { project: first.tree, base: head?.head });
    const files = page?.items as { path: string; executable: boolean; size: number }[];
    assert.equal(
      files.some((e) => e.path === "input"),
      false,
    );
    assert.equal(files.find((e) => e.path === "build.sh")?.executable, false);
    assert.equal(files.find((e) => e.path === "large")?.size, (4 << 20) + 1);
    const same = await prepare();
    await authorize(same.request);
    assert.deepEqual(await publish(same.request), { ...receipt, request: same.request, changes: 0 });
    const remote = await call("weave_write", {
      project: first.tree,
      base: head?.head,
      key: "remote",
      path: "build.sh",
      data: "remote",
    });
    assert.equal(remote?.kind, "saved");
    await writeFile(join(root, "build.sh"), "local");
    const conflict = await prepare();
    await authorize(conflict.request);
    await assert.rejects(publish(conflict.request), /Working Tree conflict/);
    assert.equal(await readFile(join(root, "build.sh"), "utf8"), "local");
    assert.equal(
      await readAt(first.tree, (remote.head as { revision: number }).revision, "build.sh"),
      "remote",
    );
    await writeFile(join(root, "build.sh"), "remote");
    const reconciled = await prepare();
    await authorize(reconciled.request);
    assert.equal((await publish(reconciled.request)).changes, 0);
    await privateState();
  },
);

test(
  "a worktree request does not follow local changes, redirects to another origin or links",
  withCli,
  async (t) => {
    const { p } = await fixture(t, true, false, true);
    const { call } = await personalSession(t, p);
    const { root, home, prepare, publish, helper, git } = await gitWorktree(t, p.origin);
    for (const bad of [
      "http://example.org",
      p.origin + "/path",
      p.origin + "?query",
      p.origin.replace("://", "://someone@"),
    ])
      await assert.rejects(helper(root, "--origin", bad), /HTTPS origin/);
    await assert.rejects(prepare(home), /root of a Git worktree/);
    const { request } = await prepare();
    await call("weave_publish", { request });
    await assert.rejects(helper(root, "--origin", "https://example.invalid"), /another Weave origin/);
    await writeFile(join(root, "input"), "changed");
    await assert.rejects(publish(request), /checkout changed/);
    assert.equal(((await call("weave_projects"))?.projects as unknown[]).length, 1);
    await rm(join(root, "input"));
    await symlink(join(root, ".env"), join(root, "input"));
    await assert.rejects(prepare(), /regular|link|file/);
    await rm(join(root, "input"));
    await git(root, "update-index", "--skip-worktree", "input");
    await assert.rejects(prepare(), /skip-worktree/);
  },
);

test(
  "a lost stage, commit and proof recover the exact published revision across edits and restart",
  withCli,
  async (t) => {
    const { p } = await fixture(t, true, false, true, loseReplies);
    const { call } = await personalSession(t, p);
    const { root, prepare, publish } = await gitWorktree(t, p.origin);
    const { request } = await prepare();
    await call("weave_publish", { request });
    await assert.rejects(publish(request), /Could not confirm/);
    const projects = (await call("weave_projects"))?.projects as { id: string }[];
    assert.equal(projects.length, 2);
    const project = projects[1].id;
    const tree = async () => (await call("weave_tree", { project }))?.head as { revision: number };
    assert.equal((await tree()).revision, 1);
    await assert.rejects(publish(request), /Could not confirm/);
    const published = await tree();
    assert.equal(published.revision, 2);
    await call("weave_write", {
      project,
      base: published,
      key: "unrelated",
      path: "remote",
      data: "retained",
    });
    await writeFile(join(root, "input"), "new local edits");
    await assert.rejects(prepare(), /Recover the earlier publication/);
    await p.restart();
    const recovered = await publish(request);
    assert.equal(recovered.revision, 2);
    assert.equal(recovered.tree, project);
    assert.deepEqual(await publish(request), recovered);
    const head = await tree();
    assert.equal(head.revision, 3);
    assert.equal((await call("weave_read", { project, base: head, path: "input" }))?.data, "dirty");
    assert.equal((await call("weave_read", { project, base: head, path: "remote" }))?.data, "retained");
    assert.equal(await readFile(join(root, "input"), "utf8"), "new local edits");
  },
);

test("personal link lasts through idle months, rotation and restart until unlinked", withCli, async (t) => {
  const { p, f } = await fixture(t, true, false, true);
  const { json, cli, auth, grant, creds, sdk } = await personalSession(t, p);
  const list = await json("compute", "links", "--json");
  const { signInUntil, ...completed } = grant;
  assert.ok(signInUntil);
  assert.deepEqual(list.grants, [completed]);
  assert.equal(list.before, null);
  await cli(["compute", "link", auth.link, "--trust-all"], /code|unavailable/);
  await sdk.close();
  const scoped = await begin(p.origin);
  await json(
    "compute",
    "grants",
    "issue",
    "Scoped",
    "--project",
    "working",
    "--permission",
    "readFiles",
    "--tree-access",
    "read",
    "--connect",
    scoped.request,
    "--json",
  );
  const limited = await tokens(await scoped.token((await scoped.receive("approve")).get("code")!));
  const abandoned = await begin(p.origin);
  await p.restart(101 * 86400 * 1000);
  assert.equal((await fetch(p.origin + "/mcp", { headers: bearer(creds.access_token) })).status, 401);
  assert.ok((await scoped.refresh(limited.refresh_token)).status >= 400);
  assert.equal((await abandoned.decide()).status, 400);
  let current = await tokens(await auth.refresh(creds.refresh_token));
  assert.notEqual(current.refresh_token, creds.refresh_token);
  await p.restart(100 * 86400 * 1000);
  current = await tokens(await auth.refresh(current.refresh_token));
  const renewed = await session(t, p.origin, current.access_token);
  assert.ok((await renewed.sdk.listTools()).tools.some((it) => it.name === "weave_projects"));
  const unlinked = await json("compute", "unlink", grant.id, "--json");
  assert.equal(unlinked.grant.state, "revoked");
  await assert.rejects(renewed.sdk.listTools());
  assert.equal((await auth.refresh(current.refresh_token)).status, 400);
  assert.deepEqual(f.events, []);
});

test(
  "personal link pins each Project and launch across sessions without another decision",
  withCli,
  async (t) => {
    const { p, f, mac, ipad } = await fixture(t, true, false, true);
    const { call, creds, sdk, grant } = await personalSession(t, p);
    const other = await session(t, p.origin, creds.access_token);
    const tools = (await sdk.listTools()).tools;
    assert.ok(tools.some((v) => v.name === "weave_projects"));
    assert.deepEqual(
      tools.filter((v) => /grant|admin|pair|push|link/.test(v.name)).map((t) => t.name),
      ["weave_link_compute"],
    );
    assert.deepEqual((await call("weave_projects"))?.projects, [{ id: "working", name: "Working Tree" }]);
    const created = await ipad.catalog({ kind: "createProject", name: "Second", key: "second" });
    assert.equal(created.kind, "project");
    const project = created.project.id;
    const second = { project };
    const first = { project: "working" };
    assert.deepEqual((await other.call("weave_projects", { offset: 1 }))?.projects, [
      { id: project, name: "Second" },
    ]);
    await call("weave_tree", {}, true);
    await call("weave_tree", { project: "p-00000000000000000000" }, true);
    await call("weave_tree", { project: "Second" }, true);
    assert.equal((await other.call("weave_computers"))?.kind, "inventory");
    const [base, empty] = await Promise.all([call("weave_tree", first), other.call("weave_tree", second)]);
    assert.equal(base?.name, "Working Tree");
    assert.equal(empty?.name, "Second");
    const write = { ...second, path: "project", key: "create", data: "second", createOnly: true };
    await other.call("weave_write", { ...write, base: base?.head }, true);
    const saved = await other.call("weave_write", { ...write, base: empty?.head });
    assert.ok(saved?.head);
    const edit = {
      ...second,
      path: "project",
      oldText: "second",
      newText: "new edit",
      key: "edit",
      base: saved.head,
    };
    const changed = await call("weave_edit", edit);
    assert.ok(changed?.head);
    await other.call("weave_edit", { ...edit, key: "stale" }, true);
    assert.equal(
      (await call("weave_read", { ...first, base: base?.head, path: "project" }))?.data,
      "original",
    );
    assert.equal(
      (await other.call("weave_read", { ...second, base: changed.head, path: "project" }))?.data,
      "new edit",
    );
    assert.deepEqual(f.events, []);
    await p.operator("compute/authorize", f.grant);
    const menu = await call("weave_computers", first);
    assert.equal(menu?.project, "working");
    assert.equal(menu?.automaticCommands, true);
    const request = {
      ...first,
      key: "unique",
      command,
      requirements: { revision: 2, computer: "fly-sprite" },
    };
    const plan = (await call("weave_plan", request)) as {
      id: string;
      approval: string;
      placement: { requiresApproval: boolean; project: string };
    };
    assert.equal(plan.placement.project, "working");
    assert.equal(plan.placement.requiresApproval, false);
    await other.call("weave_plan", { ...request, ...second }, true);
    await other.call("weave_computers", second);
    const launch = { id: plan.id, approval: plan.approval };
    await other.call("weave_run", { ...launch, ...second }, true);
    assert.equal((await other.call("weave_run", launch))?.kind, "status");
    const end = await control(mac).until(plan.id, (r) => !!r.published);
    assert.equal(end.exitCode, 7);
    assert.equal(end.tree, "working");
    assert.equal((await call("weave_run", launch))?.kind, "status");
    assert.equal(f.launches, 1);
    const queue = await ipad.catalog({ kind: "compute", action: { kind: "approvals" } });
    assert.ok(queue.kind === "compute" && queue.result.kind === "approvals");
    assert.deepEqual(queue.result.approvals, []);
    const link = await mac.catalog({ kind: "compute", action: { kind: "grant", id: grant.id } });
    assert.ok(link.kind === "compute" && link.result.kind === "grant");
    assert.equal(link.result.grant.admitted, 1);
    assert.equal(link.result.grant.tree, "");
    const after = await call("weave_tree", second);
    assert.deepEqual(after?.head, changed.head);
  },
);

test(
  "personal link sees a new Computer, runs ordinary commands, and waits for terminal handoff",
  withCli,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p, f, ipad, mac } = installation;
    const { call, json, cli, grant } = await personalSession(t, p);
    const { registration, manage, start, ready } = await outbound(t, installation);
    await p.operator("compute/authorize", f.grant);
    await manage({ kind: "register", registration });
    start();
    await ready();
    const project = "working";
    const inventory = await call("weave_computers", { project });
    const { options } = inventory!.choices as { options: { computer: string; online: boolean }[] };
    assert.deepEqual(options.map((item) => item.computer).sort(), ["desk", "fly-sprite"]);
    const requirements = { revision: 2, computer: "desk" };
    const plan = await call("weave_plan", {
      project,
      requirements,
      key: "new-machine",
      command: "printf 'saved' > project",
    });
    const id = String(plan?.id);
    assert.equal((await call("weave_run", { id, approval: plan?.approval }))?.kind, "status");
    const done = await control(ipad).until(id, (r) => !!r.published);
    assert.equal(done.computer, "desk");
    assert.equal(done.exitCode, 0);
    const data = await call("weave_tree", { project });
    assert.equal((await call("weave_read", { project, base: data?.head, path: "project" }))?.data, "saved");
    const term = await call("weave_terminal_open", {
      key: "handoff",
      project,
      shell: "bash",
      requirements: { ...requirements, revision: done.published },
    });
    assert.equal(term?.kind, "waiting");
    const approvals = await json("compute", "approvals", "--json");
    const review = approvals.approvals[0];
    assert.equal(review.id, term.id);
    assert.equal(review.terminalControl, true);
    assert.equal(review.project, project);
    assert.equal(review.computer, "desk");
    await cli(["compute", "approve", review.id, "--approval", review.approval], /unavailable/);
    const unlinked = await mac.catalog({ kind: "compute", action: { kind: "revoke", id: grant.id } });
    assert.equal(unlinked.kind, "compute");
    assert.deepEqual((await json("compute", "approvals", "--json")).approvals, []);
    await cli(
      ["compute", "approve", review.id, "--approval", review.approval, "--allow-control"],
      /unavailable/,
    );
    assert.equal(f.launches, 0);
  },
);

test("a fresh client can choose a route without a specific Computer or a running machine", withCli, async (t) => {
  const { p, f } = await fixture(t, true, false, true);
  const { call, sdk } = await personalSession(t, p);
  const { instructions, descriptions, catalog } = await discovery(sdk);
  const inventory = await call("weave_computers");
  assert.deepEqual(inventory?.computers, []);
  assert.doesNotMatch(catalog, /fly-sprite|macbook|homelab|t3-cloud/i);
  const account = execFileSync(process.execPath, [join(import.meta.dirname, "../../scripts/compute-instructions.ts")], {
    encoding: "utf8",
  });
  for (const text of [
    account,
    instructions,
    descriptions.get("weave_computers")!,
    descriptions.get("weave_exec")!,
    String(inventory.guidance),
  ]) {
    assert.doesNotMatch(text, /fly-sprite|macbook|homelab|t3-cloud/i);
    assert.match(text, /explicit targets/);
    assert.match(text, /OS, architecture/);
    assert.match(text, /cost limits/);
    assert.match(text, /compute --json list.*compute --json inspect NAME/);
    assert.match(text, /directories=true/);
    assert.match(text, /remote names match weave_computers/);
    assert.match(text, /local target always runs on the caller/);
    assert.match(text, /untracked files/);
    assert.match(text, /compute exec NAME --here -- PROGRAM/);
    assert.match(text, /parallel.*second writer/);
    assert.match(text, /compute status ID.*compute resume ID/);
    assert.match(text, /weave_worktree_run/);
    assert.match(text, /weave_publish/);
  }
  assert.match(descriptions.get("weave_link_compute")!, /owner consent/);
  assert.equal(f.launches, 0);
  assert.deepEqual(f.events, []);
});

test(
  "MCP discovery takes one PandoFS edit through two Computers and back without an explicit attach",
  withCli,
  async (t) => {
    const installation = await fixture(t, true, false, true);
    const { p, f } = installation;
    const { call, sdk } = await personalSession(t, p);
    const { instructions, descriptions } = await discovery(sdk);
    assert.match(instructions, /PandoFS/);
    assert.match(instructions, /caller's local directory/);
    assert.match(instructions, /weave_computers.*tree:P.*info\.published/s);
    assert.match(instructions, /info\.published/);
    assert.match(instructions, /conflict/i);
    const exec = descriptions.get("weave_exec")!;
    assert.match(exec, /working directory/i);
    assert.match(exec, /automatic|automatically/i);
    assert.match(exec, /private/);
    assert.match(descriptions.get("weave_attach")!, /optional/i);
    assert.match(descriptions.get("weave_wait")!, /info\.published/);
    const menu = await call("weave_projects");
    assert.match(String(menu?.guidance), /project.*tree/);
    assert.match(String(menu?.guidance), /Working Tree ID/);
    assert.match(String(menu?.guidance), /ungrouped/);
    assert.match(instructions, /compute exec NAME --here/);
    const project = (menu?.projects as { id: string }[])[0].id;
    const initial = await call("weave_tree", { project });
    assert.match(String(initial?.guidance), /weave_exec/);
    const saved = await call("weave_edit", {
      project,
      base: initial?.head,
      key: "source",
      path: "project",
      oldText: "original",
      newText: "edited",
    });
    assert.equal(saved?.kind, "saved");
    assert.deepEqual(f.events, []);
    f.source = "edited";
    const host = await outbound(t, installation, "macbook");
    await host.manage({ kind: "register", registration: host.registration });
    host.start();
    await host.ready();
    await p.operator("compute/authorize", f.grant);
    const inventory = await call("weave_computers");
    assert.equal(inventory?.automaticCommands, true);
    assert.match(String(inventory.guidance), /weave_projects/);
    assert.match(String(inventory.guidance), /private/);
    assert.equal(f.launches, 0);
    const first = await call("weave_exec", {
      tree: project,
      revision: (saved.head as { revision: number }).revision,
      computer: "fly-sprite",
      command,
      key: "test",
      waitMs: 0,
    });
    assert.equal(first?.kind, "execution");
    // This fixture exits 7 after writing a diagnostic. It still publishes.
    const done = await call("weave_wait", { id: first.id, waitMs: 10000 });
    const info = done?.info as { exitCode: number; published: number };
    assert.equal(info.exitCode, 7);
    assert.equal(info.published, 4);
    const snapshot = await call("weave_tree", { project, revision: info.published });
    assert.equal((snapshot?.head as { revision: number }).revision, info.published);
    const second = await call("weave_exec", {
      tree: project,
      revision: info.published,
      computer: "macbook",
      command: "cat project && printf verified > report",
      key: "inspect",
      waitMs: 10000,
    });
    assert.equal((second?.output as { text: string }[])[0]?.text, "result\n");
    const after = second?.info as { exitCode: number; published: number };
    assert.equal(after.exitCode, 0);
    const files = await call("weave_tree", { project, revision: after.published });
    assert.equal(
      (await call("weave_read", { project, base: files?.base, path: "report" }))?.data,
      "verified",
    );
    const historical = await call("weave_tree", { project, revision: info.published });
    assert.deepEqual(historical?.base, snapshot?.head);
    assert.deepEqual(historical?.head, files?.head);
    assert.match(String(historical?.guidance), /base/);
    const copies = await call("weave_attachments");
    assert.match(String(copies?.guidance), /weave_exec/);
    assert.deepEqual((copies?.attachments as { computer: string }[]).map((a) => a.computer).sort(), [
      "fly-sprite",
      "macbook",
    ]);
    assert.equal(f.launches, 1);
  },
);

test(
  "only the owner can release a lost standalone Sprite launch after a verified cold stop",
  withCli,
  async (t) => {
    const { p, f, status } = await fixture(t, true, false, true);
    const { call, json, creds, sdk } = await personalSession(t, p);
    await p.operator("compute/authorize", f.grant);
    const computer = "fly-sprite";
    f.refuseLaunch = true;
    const request = { key: "unknown", command: "uname -sm", computer, waitMs: 9000 };
    const result = await call("weave_exec", request);
    const { id, info } = result as { id: string; info: { state: string; tree: string | null } };
    assert.equal(info.state, "unknown");
    assert.equal(info.tree, null);
    assert.equal(f.phase, "running");
    assert.equal((await status()).state, "active");
    const proof = { id, machine: f.grant.machine.id, grant: (await status()).grantId };
    const check = "compute/check-unknown";
    const release = "compute/release-unknown";
    const held = { id, reservation: "held" };
    const ledger = async () => (await json("compute", "grants", "list", "--json")).grants[0];
    const before = await ledger();
    assert.equal(before.active, 1);
    assert.equal(
      ((await call("weave_computers"))?.computers as { available: boolean }[])[0].available,
      false,
    );
    assert.deepEqual(await p.operator(check, proof), held);
    const prior = [...f.events];
    assert.equal((await p.post(release, proof, creds.access_token)).status, 404);
    for (const stale of [
      { id: "wp-" + "a".repeat(22) },
      { machine: "other" },
      { grant: "0".repeat(64) },
      { force: true },
    ])
      assert.equal((await p.post(release, { ...proof, ...stale })).status, 400);
    for (const phase of ["running", "suspended", "warm", "gone"]) {
      f.phase = phase;
      assert.equal((await p.post(release, proof)).status, 400);
      assert.deepEqual(await p.operator(check, proof), held);
    }
    f.phase = "cold";
    f.missingLimit = true;
    assert.equal((await p.post(release, proof)).status, 400);
    f.missingLimit = false;
    await sdk.close();
    await p.restart();
    assert.deepEqual(await p.operator(check, proof), held);
    // Lose the response. Another owner read and identical submission must
    // recover the same evidence without stopping or cleaning any directory.
    assert.equal((await p.post(release, proof)).status, 200);
    await p.restart();
    const receipt = await p.operator<{ id: string; reservation: string; at: number }>(check, proof);
    assert.equal(receipt.id, id);
    assert.equal(receipt.reservation, "released");
    assert.ok(receipt.at > 0);
    assert.deepEqual(await p.operator(release, proof), receipt);
    assert.deepEqual(f.events, prior);
    assert.deepEqual(f.cleaned, []);
    assert.equal((await status()).state, "ready");
    const after = await ledger();
    assert.equal(after.active, 0);
    assert.equal(after.admitted, before.admitted);
    assert.equal(after.reservedMicros, before.reservedMicros);
    const other = await session(t, p.origin, creds.access_token);
    const original = await other.call("weave_exec", request);
    assert.equal(original?.id, id);
    assert.equal((original.info as typeof info).state, "unknown");
    assert.match((original.info as { detail: string }).detail, /cold stop.*Do not repeat/);
    assert.doesNotMatch(JSON.stringify(original), /weave-env-|coldRelease|weave-work-/);
    assert.equal(f.events.filter((e) => e === "refused").length, 1);
    assert.equal(f.launches, 0);
    f.refuseLaunch = false;
    const fresh = await other.call("weave_exec", {
      computer,
      command,
      tree: "working",
      revision: 2,
      key: "build",
      waitMs: 10000,
    });
    assert.equal((fresh?.info as { published: number }).published, 3);
    assert.equal(f.launches, 1);
    assert.deepEqual(await p.operator(check, proof), receipt);
    assert.equal((await p.post(release, { ...proof, id: fresh?.id })).status, 400);
    assert.deepEqual(f.bad, []);
  },
);

test(
  "Compute v1 uses the OAuth identity for a tree-free command, exact replay, PTY review and revocation",
  withCli,
  async (t) => {
    const project = await fixture(t, true, false, true);
    const { p, f, mac } = project;
    const { call, json, creds, sdk } = await personalSession(t, p);
    const host = await outbound(t, project);
    await host.manage({ kind: "register", registration: host.registration });
    host.start();
    await host.ready();
    const names = (await sdk.listTools()).tools.map((t) => t.name);
    assert.ok(
      names.includes("weave_exec") && names.includes("weave_attach") && !names.includes("weave_plan"),
    );
    const computer = "desk";
    const request = { key: "tree-free", command: "echo personal", computer, waitMs: 9000 };
    const result = await call("weave_exec", request);
    assert.equal(result?.kind, "execution");
    const { id, info, output } = result as {
      id: string;
      info: { tree: string | null; state: string };
      output: { text: string }[];
    };
    assert.equal(info.state, "succeeded");
    assert.equal(info.tree, null);
    assert.equal(output[0].text, "personal\n");
    const other = await session(t, p.origin, creds.access_token);
    assert.equal((await other.call("weave_exec", request))?.id, id);
    await other.call("weave_exec", { ...request, command: "false" }, true);
    assert.equal((await other.call("weave_output", { id }))?.id, id);
    const tree = "working";
    assert.equal((await call("weave_attach", { computer, tree, key: "one" }))?.kind, "attached");
    const bound = await call("weave_exec", {
      ...request,
      tree,
      key: "bound",
      command: "printf edited > project",
    });
    assert.equal((bound?.info as { published: number }).published, 3);
    assert.equal((await other.call("weave_detach", { computer, tree, key: "two" }))?.kind, "detached");
    const pty = await call("weave_exec", { computer, pty: true, command: "echo hello", key: "interactive" });
    assert.equal(pty?.kind, "waiting");
    const review = (await json("compute", "approvals", "--json")).approvals[0];
    assert.equal(review.command, "echo hello");
    assert.equal(review.terminalControl, true);
    assert.equal((await other.call("weave_status", { id: pty?.id }))?.kind, "waiting");
    await json("compute", "approve", review.id, "--approval", review.approval, "--allow-control", "--json");
    await control(mac).until(review.id, (r) => r.exitCode === 0);
    assert.equal((await call("weave_status", { id: review.id }))?.kind, "execution");
    assert.deepEqual(f.events, []);
    await json("compute", "unlink", review.grant, "--json");
    await assert.rejects(() => call("weave_exec", request));
  },
);

test(
  "a scoped OAuth client cannot escape its Working Tree or skip revision and owner approval",
  withCli,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true);
    const { call, json, sdk } = await fileSession(
      t,
      p,
      "readFiles,editFiles,inspect,run,logs",
      "working",
      true,
    );
    await p.operator("compute/authorize", f.grant);
    const args = { command, computer: "fly-sprite", key: "scoped" };
    const { instructions, catalog, descriptions } = await discovery(sdk);
    assert.doesNotMatch(catalog, /weave_projects|weave_attach/);
    assert.match(instructions, /granted Working Tree/);
    assert.match(descriptions.get("weave_exec")!, /head.revision/);
    const fixed = await call("weave_computers");
    assert.equal(fixed?.automaticCommands, false);
    assert.match(String(fixed.guidance), /owner approval/);
    assert.match(String(fixed.guidance), /head.revision/);
    const details = await call("weave_tree");
    assert.match(String(details?.guidance), /weave_exec/);
    assert.doesNotMatch(String(details?.guidance), /weave_projects|weave_attach/);
    const names = (await sdk.listTools()).tools.map((t) => t.name);
    assert.ok(
      names.includes("weave_exec") && !names.includes("weave_attach") && !names.includes("weave_input"),
    );
    await call("weave_exec", args, true);
    await call("weave_exec", { ...args, tree: "computer-only", revision: 2 }, true);
    await call("weave_exec", { ...args, computer: "desk", revision: 2 }, true);
    await call("weave_exec", { ...args, pty: true, revision: 2 }, true);
    const pending = await call("weave_exec", { ...args, revision: 2 });
    assert.equal(pending?.kind, "waiting");
    const review = (await json("compute", "approvals", "--json")).approvals[0];
    assert.equal(review.id, pending?.id);
    assert.equal(review.tree, "working");
    await json("compute", "deny", review.id, "--approval", review.approval, "--json");
    await call("weave_status", { id: review.id }, true);
    assert.equal(f.launches, 0);
  },
);

async function whilePartHeld(origin: string, change: () => Promise<unknown>) {
  const url = origin + "/fixture/held";
  try {
    for (let n = 0; n < 300; n++) {
      if ((await (await fetch(url)).json()) === true) {
        await change();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.fail("Expected the Dispatcher to accept a part and hold the receipt.");
  } finally {
    await fetch(url, { method: "POST" });
  }
}

test(
  "the upload lease is staging-only, bound to its proof, request, tree and base and fenced on unlink",
  withCli,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, holdPartReply);
    const { call, json, grant } = await personalSession(t, p);
    const proof = "a".repeat(64) + "." + "b".repeat(64);
    const request = createHash("sha256")
      .update(p.origin + " " + proof)
      .digest("hex");
    const authorization = "WeaveWorktree " + proof;
    const post = (input: object) =>
      fetch(p.origin + "/mcp/worktree", {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(input),
      });
    await call("weave_publish", { request });
    const {
      value: { base, project },
    } = (await (await post({ kind: "open", project: null })).json()) as {
      value: { base: { revision: number; revisionId: string }; project: string };
    };
    const operation = "sync-" + request;
    const {
      value: { ticket },
    } = (await (await post({ project, request: { kind: "lease", base, operation } })).json()) as {
      value: { ticket: string };
    };
    const upload = (
      request: object,
      body = Buffer.from("x"),
      tree = project,
      headers: Record<string, string> = {},
    ) => {
      const header = Buffer.from(JSON.stringify({ codec: "raw", page: { project: tree, request } }));
      const size = Buffer.alloc(4);
      size.writeUInt32BE(header.length);
      return fetch(p.origin + "/mcp/worktree", {
        method: "POST",
        headers: {
          authorization,
          "content-type": "application/vnd.weave.upload-v1",
          "weave-upload": ticket,
          ...headers,
        },
        body: Buffer.concat([size, header, body]),
      });
    };
    const id = createHash("sha256").update("x").digest("hex");
    const item = { kind: "put", path: "sample", id, size: 1, executable: false };
    const pack = { kind: "pack", base, operation, index: 0, changes: [item] };
    for (const kind of ["publish", "proof", "command", "head", "readPack", "probePack", "seal", "manifest"]) {
      assert.equal((await upload({ ...pack, kind })).status, 400);
    }
    assert.equal(
      (await upload(pack, undefined, undefined, { authorization: "WeaveRun " + proof })).status,
      403,
    );
    assert.equal((await upload(pack, undefined, undefined, { "weave-upload": ticket + "0" })).status, 403);
    assert.equal((await upload(pack, undefined, undefined, { origin: p.origin })).status, 404);
    assert.equal((await upload(pack, undefined, "p-" + "f".repeat(20))).status, 400);
    assert.equal((await upload({ ...pack, operation: "sync-" + id })).status, 400);
    assert.equal((await upload({ ...pack, base: { ...base, revision: 2 } })).status, 400);
    for (const path of [".git/HEAD", ".env", "../other", "node_modules/package/src"])
      assert.equal((await upload({ ...pack, changes: [{ ...item, path }] })).status, 400);
    assert.equal((await upload({ ...pack, changes: [{ ...item, kind: "copy" }] })).status, 400);
    assert.equal((await upload(pack, Buffer.from("y"))).status, 400);
    assert.equal((await upload(pack, Buffer.from("xx"))).status, 400);
    const result = await upload(pack);
    assert.equal(result.status, 200);
    const {
      value: { pack: receipt },
    } = (await result.json()) as { value: { pack: string } };
    assert.match(receipt, /^[a-f0-9]{64}$/);
    assert.equal((await call("weave_worktree_status", { request }))?.phase, "upload");
    assert.deepEqual((await call("weave_tree", { project }))?.head, base);
    const pending = upload({ kind: "part", operation, base, path: "split", id, size: 1, index: 0 });
    await whilePartHeld(p.origin, () => json("compute", "unlink", grant.id, "--json"));
    assert.equal((await pending).status, 403, "Tree refused the late reply after unlink");
    assert.equal((await upload(pack)).status, 403);
    assert.equal(
      (await post({ project, request: { kind: "seal", base, operation, packs: [receipt] } })).status,
      403,
    );
    await p.restart();
    assert.equal((await upload(pack)).status, 403);
    assert.equal(f.launches, 0);
  },
);

for (const mode of ["run", "publish"])
  test(`a direct ${mode} rechecks Git selection after an in-flight split file`, withSync, async (t) => {
    const { p, f } = await fixture(t, true, false, true, holdPartReply);
    const { call } = await personalSession(t, p);
    const { root, git, prepare, publish, prepareRun, resume } = await gitWorktree(t, p.origin);
    const bytes = Buffer.alloc(5 << 20, 48);
    await writeFile(join(root, "split"), bytes);
    await git(root, "add", "--", "split");
    const run = mode === "run";
    const { request } = await (run ? prepareRun() : prepare());
    if (run) await call("weave_worktree_run", { request, computer: "offline", command });
    else await call("weave_publish", { request });
    const attempt = (run ? resume(request) : publish(request)).then(
      () => undefined,
      (e: Error) => e,
    );
    await whilePartHeld(p.origin, () => git(root, "rm", "--cached", "--", "split"));
    const failure = await attempt;
    assert.ok(failure);
    assert.match(failure.message, /checkout changed|Git index changed|selection changed/i);
    const projects = (await call("weave_projects"))?.projects as { id: string }[];
    const project = projects.find((item) => item.id !== "working")!.id;
    const current = async () => (await call("weave_tree", { project }))?.head as { revision: number };
    assert.equal((await current()).revision, 1);
    assert.deepEqual(await readFile(join(root, "split")), bytes);
    await git(root, "add", "--", "split");
    if (run) assert.equal((await resume(request, 1)).phase, "launch");
    else assert.equal((await publish(request)).revision, 2);
    assert.equal((await current()).revision, 2);
    assert.equal(f.launches, 0);
  });

for (const mode of ["run", "publish"])
  test(
    `a direct ${mode} refills past a stalled first receipt, preserves split files and publishes once`,
    withSync,
    async (t) => {
      const { p, f } = await fixture(t, true, false, true, reorderedUpload);
      const { call } = await personalSession(t, p);
      const { root, git, prepare, publish, prepareRun, resume, observations } = await gitWorktree(
        t,
        p.origin,
      );
      for (let i = 0; i < 8; i++)
        await writeFile(join(root, "blob" + i), Buffer.alloc((i === 1 || i === 4 ? 5 : 3) << 20, 65 + i));
      await git(root, "add", "--", "blob*");
      let tree;
      if (mode === "run") {
        const { request } = await prepareRun();
        await call("weave_worktree_run", { request, computer: "offline", command });
        assert.equal((await resume(request, 1, "--progress", "json")).phase, "launch");
        const samples = observations
          .filter((o) => o.value.phase === "upload")
          .map((o) => Number(o.value.completedBytes));
        assert.ok(samples.length > 1 && samples.every((x, i) => i === 0 || x >= samples[i - 1]));
        tree = (await call("weave_worktree_status", { request }))?.project;
      } else {
        const { request } = await prepare();
        await call("weave_publish", { request });
        tree = (await publish(request)).tree;
      }
      const head = (await call("weave_tree", { project: tree }))?.head as { revision: number };
      assert.equal(head.revision, 2);
      const items = (await call("weave_list", { project: tree, base: head }))?.items as {
        path: string;
        size: number;
      }[];
      for (const i of [1, 4]) assert.equal(items.find((v) => v.path === "blob" + i)?.size, 5 << 20);
      assert.equal(f.launches, 0);
    },
  );

test(
  "a one-way seal must include the complete selected and retained tree before commit",
  withSync,
  async (t) => {
    const { p, f } = await fixture(t, true, false, true, changeFirstSeal);
    const { call } = await personalSession(t, p);
    const { root, git, prepare, publish } = await gitWorktree(t, p.origin);
    const initial = await prepare();
    await call("weave_publish", { request: initial.request });
    const { tree: project } = await publish(initial.request);
    const head = async () => (await call("weave_tree", { project }))?.head as { revision: number };
    assert.equal((await head()).revision, 2);
    await call("weave_write", {
      project,
      base: await head(),
      path: "remote",
      data: "retained",
      key: "remote",
    });
    for (let i = 0; i < 130; i++) writeFileSync(join(root, "entry-" + i), "fresh " + i);
    await git(root, "add", "--", "entry-*");
    await rm(join(root, "input"));
    const { request } = await prepare();
    await call("weave_publish", { request });
    await assert.rejects(publish(request), /Sealed Working Tree differs/);
    assert.equal((await head()).revision, 3);
    assert.equal((await publish(request)).revision, 4);
    const base = await head();
    assert.equal((await call("weave_read", { project, base, path: "remote" }))?.data, "retained");
    assert.equal((await call("weave_read", { project, base, path: "entry-129" }))?.data, "fresh 129");
    assert.equal(f.launches, 0);
  },
);
