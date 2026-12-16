import type { JsonObject } from "@earendil-works/pi-durable";
import type { ToolSpec } from "../waits.ts";
import type { Append, Call, Operation, PolicyState, Receipt, Service, Services } from "./types.ts";
type McpReply = { isError?: boolean; content: { type: string; text?: string }[] };
import { compile, obj, opt, str } from "@earendil-works/pi-schema";
import type { ChildCall } from "../../protocol/api/operations.ts";
import { catalog as operations, childMethods } from "../../protocol/api/operations.ts";
import { ask, result, unknown } from "../waits.ts";

const path = obj({ path: str() });
const files = (
  [
    ["list", "List a relative directory.", path],
    ["read", "Read a file.", path],
    ["search", "Search for literal text.", obj({ query: str() })],
    ["edit", "Replace a file at the current revision.", obj({ path: str(), text: str() })],
    ["diff", "Show the last change to a file.", path],
    ["history", "List file revisions.", path],
  ] as const
).map(([name, description, inputSchema]) => ({ name: "weave_" + name, description, inputSchema }));
const shell = {
  name: "weave_shell",
  description: "Run a shell command in the selected working tree.",
  inputSchema: obj({ command: str() }),
};

const api = {
  name: "weave_api",
  description:
    "Discover operations with api.list. Supply method and args. Only direct children are controllable. Use thread.inspect to obtain the generation before prompt or cancel. Changes require approval.",
  inputSchema: obj({
    method: str(),
    args: opt(
      obj({
        key: opt(str()),
        threadId: opt(str()),
        generation: opt(str()),
        text: opt(str()),
        turnId: opt(str()),
      }),
    ),
  }),
};

const validators = new Map<string, { check: (input: unknown) => boolean }>(
  operations("parent")
    .filter((op) => childMethods.some((name) => op.name === name))
    .map((op) => [op.name, compile(op.input)]),
);
// Resolve from the committed Thread context. The model never supplies
// a caller, parent ID or credential. Revalidate persisted calls on recovery.
export function childCall(args: JsonObject): ChildCall | undefined {
  const { method, args: input = {} } = args;
  if (Object.keys(args).some((k) => k !== "method" && k !== "args") || typeof method !== "string") return;
  if (validators.get(method)?.check(input)) return { method, args: input } as ChildCall;
}

function apiCall(s: PolicyState, c: Call, services: Services, append: Append) {
  const { args, callId } = c;
  const child = childCall(args);
  if (services.children && child) {
    const { method } = child;
    c.service = "children";
    c.target = { grant: s.generation };
    c.key = s.generation + "/" + callId;
    if (method === "thread.create" || method === "thread.prompt" || method === "thread.cancel")
      c.requestId = callId;
    // Show only the explicitly validated operation. Include the exact
    // prompt / turn and incarnation that the person would authorize.
    append({
      kind: "toolProposed",
      tool: c.name,
      callId,
      summary: method + " " + JSON.stringify(child.args),
      ...(c.requestId ? { approvalId: callId } : {}),
    });
    return;
  }
  const visible = operations(services.children ? "parent" : "agent");
  const noArgs =
    Object.keys(args).length === 1 ||
    (Object.keys(args).length === 2 &&
      args.args &&
      typeof args.args === "object" &&
      Object.keys(args.args).length === 0);
  if (noArgs && args.method === "api.list") c.reply = result(JSON.stringify(visible));
  else if (noArgs && args.method === "whoami")
    c.reply = result(
      JSON.stringify({ caller: "agent", threadId: s.threadId, turnId: s.turn?.id, home: s.home }),
    );
  else if (child?.method === "thread.list") c.reply = result(JSON.stringify({ threadIds: [s.threadId] }));
  else c.reply = result("Operation unavailable", true);
  append({ kind: "toolProposed", tool: c.name, callId, summary: "Read Weave context" });
  append({ kind: "toolEnded", callId, outcome: c.reply.isError ? "failed" : "succeeded", content: [] });
}

export function catalog(services: Services) {
  return [...files, shell, api, ...(services.mcp?.tools ?? [])];
}

// The private target is a versioned grant reference, never a credential.
// Selection runs once. All later phases, including reconciliation and
// publication, receive that same value, independent of the current home.
export function propose(s: PolicyState, append: Append, c: Call, services: Services) {
  const { name, args, callId } = c;
  const refuse = (message: string) => {
    c.reply = result(message, true);
  };
  if (name === api.name) return apiCall(s, c, services, append);
  if (name === ask.name) {
    if (typeof args.question !== "string" || !args.question) return refuse("Empty question");
    c.requestId = callId;
    append({ kind: "question", requestId: callId, question: args.question });
    return;
  }
  const file = files.some((f) => f.name === name);
  c.service = file ? "files" : name === shell.name ? "compute" : "mcp";
  const service = services[c.service];
  if (
    file &&
    ((args.path != null && typeof args.path !== "string") ||
      args.path?.startsWith("/") ||
      args.path?.split("/").includes("..") ||
      args.path?.includes("\0"))
  )
    return refuse("Use a path inside the working tree");
  if (!service) return refuse("Tool unavailable");
  const context = s.home ? services.session(s.home) : { tree: s.tree };
  if (c.service !== "mcp" && !context?.tree) return refuse("Select a working tree first");
  if (c.service === "compute" && !context?.compute) return refuse("Select a compute policy first");
  const minimumRevision = s.revisions?.find((r) => r.tree === context?.tree)?.revision;
  const target = service.resolve({ home: s.home, ...context, name, args, minimumRevision });
  if (!target) return refuse("Target unavailable");
  if (c.service !== "mcp" && (target.tree !== context?.tree || target.revision == null))
    return refuse("Invalid working tree binding");
  c.target = target;
  c.key = s.generation + "/" + callId;
  if (!file || name === "weave_edit") c.requestId = callId;
  append({
    kind: "toolProposed",
    tool: name,
    callId,
    summary: service.describe(c as Operation),
    ...(c.requestId ? { approvalId: c.requestId } : {}),
  });
}

export function finish(s: PolicyState, append: Append, receipt?: Receipt | null) {
  const c = s.turn!.call as Operation;
  if (receipt?.state === "publish") {
    c.publication = receipt;
    return;
  }
  const outcome =
    receipt && (receipt.state === "failed" || receipt.state === "succeeded" || receipt.state === "cancelled")
      ? receipt.state
      : "unknown";
  append({ kind: "toolEnded", callId: c.callId, outcome, content: [] });
  if (outcome === "unknown" || !receipt) {
    s.turn!.uncertain = true;
    c.reply = unknown("Operation outcome unknown. Do not repeat this call.");
  } else {
    // A failed or cancelled command may have published files before it settled.
    const tree = c.target.tree;
    if (tree && receipt.revision != null) {
      const revisions = s.revisions ?? [];
      const seen = revisions.find((r) => r.tree === tree);
      if (!seen || seen.revision < receipt.revision)
        s.revisions = revisions.filter((r) => r.tree !== tree).concat({ tree, revision: receipt.revision });
    }
    c.reply = result(receipt.text || outcome, outcome !== "succeeded");
  }
}

// MCP tools come from a trusted, explicitly granted catalog. Without a
// receipt API a lost reply is uncertain, even if the peer reconnects.
export function mcpService(
  tools: ToolSpec[],
  peer: { mcp(method: string, p: { name: string; arguments: JsonObject }): McpReply | Promise<McpReply> },
  grant: string,
): Service & { tools: ToolSpec[] } {
  return {
    tools,
    resolve: ({ name }) => (tools.some((t) => t.name === name) ? { grant } : null),
    describe: (c) => "Call " + c.name + " via MCP",
    authorized: (c) => c.target.grant === grant && tools.some((t) => t.name === c.name),
    async start(c) {
      const response = await peer.mcp("tools/call", { name: c.name, arguments: c.args });
      return {
        state: response.isError ? "failed" : "succeeded",
        text: response.content.map((p) => p.text ?? JSON.stringify(p)).join("\n"),
      };
    },
  };
}
