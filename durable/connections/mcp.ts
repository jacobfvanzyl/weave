import type { JsonObject } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { canonical } from "../../compute/canonical.ts";
import type { Operation, Receipt, Services } from "../native/types.ts";
import type { ToolSpec } from "../waits.ts";
import type { Access, Mcp } from "./grants.ts";

// An authenticated, initialized MCP peer on the broker. Only these two
// requests are needed. The broker keeps its transport and credentials private.
export interface McpPeer {
  request(method: "tools/list" | "tools/call", params: JsonObject, signal: AbortSignal): Promise<unknown>;
  safe(text: string): boolean;
}
export type McpBroker = (access: Access, signal: AbortSignal) => Promise<McpPeer>;

// An offline service must not prevent attaching to the Thread or answering
// a parked request. Abort the transport and bound the wait independently.
async function bounded<T>(ms: number, work: (signal: AbortSignal) => Promise<T>) {
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), ms);
  try {
    return await Promise.race([
      work(control.signal),
      new Promise<never>((_, reject) =>
        control.signal.addEventListener("abort", () => reject(Error("MCP timeout"))),
      ),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

// Ignore descriptions, prompts, annotations and capabilities from the server.
// An incomplete or ambiguous listing never makes a tool available.
async function discover(peer: McpPeer, access: Access, signal: AbortSignal) {
  const catalog = new Map<string, unknown>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 32 && !signal.aborted && access.active(); page++) {
    const reply = await peer.request("tools/list", cursor ? { cursor } : {}, signal);
    if (!record(reply) || !Array.isArray(reply.tools) || catalog.size + reply.tools.length > 1024) break;
    for (const tool of reply.tools) {
      if (!record(tool) || typeof tool.name !== "string" || catalog.has(tool.name))
        throw Error("Invalid MCP catalog");
      catalog.set(tool.name, tool.inputSchema);
    }
    if (reply.nextCursor === undefined) return catalog;
    if (typeof reply.nextCursor !== "string" || !reply.nextCursor || seen.has(reply.nextCursor)) break;
    cursor = reply.nextCursor;
    seen.add(cursor);
  }
  throw Error("Incomplete MCP catalog");
}

function contract(permission: Mcp) {
  const { schema, alias: name, description, fixed } = permission;
  const { properties, required = [] } = schema;
  if (
    !/^mcp_[a-zA-Z0-9_-]{1,60}$/.test(name) ||
    !permission.tool ||
    !description ||
    schema.type !== "object" ||
    !record(properties) ||
    schema.additionalProperties !== false ||
    !Array.isArray(required) ||
    !record(fixed) ||
    Object.entries(fixed).some(([k, v]) => !Object.hasOwn(properties, k) || typeof v !== "string" || !v)
  )
    throw Error("Invalid MCP Grant");
  const visible = (k: string) => !Object.hasOwn(fixed, k);
  const inputSchema = {
    type: "object",
    additionalProperties: false,
    properties: Object.fromEntries(Object.entries(properties).filter(([key]) => visible(key))),
    required: required.filter(visible),
  };
  const publicInput = compile(inputSchema);
  const upstream = compile(schema);
  return {
    spec: { name, description, inputSchema } satisfies ToolSpec,
    args(input: JsonObject) {
      if (!publicInput.check(input) || Object.keys(input).some((key) => !visible(key))) return;
      const args = { ...input, ...fixed };
      if (upstream.check(args)) return args;
    },
  };
}

const failed = (text: string): Receipt => ({ state: "failed", text });

function result(peer: McpPeer, reply: unknown, access: Access): Receipt {
  if (
    !record(reply) ||
    !Array.isArray(reply.content) ||
    reply.content.some((item) => !record(item) || item.type !== "text" || typeof item.text !== "string")
  )
    return { state: "unknown" };
  if (reply.isError === true) return failed("MCP tool failed");
  if (reply.isError !== undefined && reply.isError !== false) return { state: "unknown" };
  const text = reply.content.map((item) => item.text).join("\n");
  if (
    !access.active() ||
    text.length > 32768 ||
    text.includes(access.connection.account) ||
    peer.safe(text) !== true
  )
    return { state: "succeeded", text: "MCP tool succeeded. Result withheld." };
  return { state: "succeeded", text };
}

// Construct once per authenticated caller. Discovery and dispatch both use
// the selected Connection's broker. Never fall back to a different account.
export async function mcpService(
  caller: string,
  grants: readonly Access[],
  brokers: ReadonlyMap<string, McpBroker>,
): Promise<NonNullable<Services["mcp"]>> {
  const tools: ToolSpec[] = [];
  const routes = new Map<
    string,
    { access: Access; broker: McpBroker; permission: Mcp; contract: ReturnType<typeof contract> }
  >();
  const candidates = new Map<string, { access: Access; permission: Mcp }>();
  // Connection availability must never choose an account. A duplicate
  // live alias is ambiguous even if only one broker currently answers.
  for (const access of grants) {
    const { grant } = access;
    const { permission } = grant;
    if (grant.caller !== caller || permission.kind !== "mcp" || !access.active()) continue;
    if (candidates.has(permission.alias)) throw Error("Ambiguous MCP Grant");
    candidates.set(permission.alias, { access, permission });
  }
  // Brokers can narrow even discovery to one Grant. Never reuse a peer's
  // catalog across Grants on the same Connection. Overlap the bounded
  // requests so offline services cost at most one timeout on attach.
  const listings = await Promise.all(
    Array.from(candidates.values(), async ({ access, permission }) => {
      const broker = brokers.get(access.connection.broker);
      if (!broker || !access.active()) return;
      try {
        const found = await bounded(5000, async (signal) =>
          discover(await broker(access, signal), access, signal),
        );
        if (
          found.has(permission.tool) &&
          canonical(found.get(permission.tool)) === canonical(permission.schema)
        )
          return { access, permission, broker };
      } catch {
        // The Thread remains usable if this Grant cannot be discovered.
      }
    }),
  );
  for (const listing of listings) {
    if (!listing?.access.active()) continue;
    const { access, permission, broker } = listing;
    const checked = contract(permission);
    routes.set(permission.alias, { access, broker, permission, contract: checked });
    tools.push(checked.spec);
  }

  function select(op: Operation) {
    const route = routes.get(op.name);
    if (
      !route ||
      op.service !== "mcp" ||
      route.access.reference !== op.target.grant ||
      !route.access.active()
    )
      return;
    const args = route.contract.args(op.args);
    if (args) return { ...route, args };
  }

  return {
    tools,
    caller,
    available: (name) => routes.get(name)?.access.active() === true,
    resolve({ name, args }) {
      const route = routes.get(name);
      return route && route.access.active() && route.contract.args(args)
        ? { grant: route.access.reference }
        : null;
    },
    describe: ({ name, args }) => "Call " + name + " via MCP " + JSON.stringify(args),
    authorized: (op) => !!select(op),
    async start(op) {
      const target = select(op);
      if (!target) return failed("Original grant unavailable");
      const { access, broker, permission, args } = target;
      let peer: McpPeer;
      try {
        peer = await bounded(5000, async (signal) => {
          const opened = await broker(access, signal);
          const catalog = await discover(opened, access, signal);
          if (canonical(catalog.get(permission.tool)) !== canonical(permission.schema))
            throw Error("MCP tool changed");
          return opened;
        });
      } catch {
        return failed("MCP broker unavailable");
      }
      if (!access.active()) return failed("Original grant unavailable");
      try {
        const reply = await bounded(60000, (signal) =>
          peer.request("tools/call", { name: permission.tool, arguments: args }, signal),
        );
        return result(peer, reply, access);
      } catch {
        // Once handed to the peer, a transport error is not proof of failure.
        // Pi will end the turn. Recovery must not call the tool a second time.
        return { state: "unknown" };
      }
    },
  };
}
