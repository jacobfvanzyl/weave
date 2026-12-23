import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import type { Grant, Sql, Atomic, Resolve, Service, Services, Operation, Receipt } from "./types.ts";
// Synthetic providers for the native contract suite. Never execute input.
import {
  fauxAssistantMessage as message,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import { mcpService, type McpPeer } from "../connections/mcp.ts";
import { Access } from "../connections/grants.ts";
import { filesOnly, execution } from "./selection.ts";

export function grant(
  options?: Parameters<typeof fauxProvider>[0],
  observe?: (context: Parameters<FauxResponseFactory>[0]) => void,
): Grant {
  const fake = fauxProvider(options);
  const call = (name: string, args: Record<string, string | boolean>) =>
    message(fauxToolCall("weave_" + name, args), { stopReason: "toolUse" });
  const reply: FauxResponseFactory = (context) => {
    observe?.(context);
    const { messages } = context;
    // A changed tool catalog appends a system message after the user input.
    // The synthetic model must answer the actual input or tool result.
    const last = messages.findLast((entry) => entry.role !== "system")!;
    if (last.role === "user" && typeof last.content === "string") {
      const [verb, ...words] = last.content.split(" ");
      const text = words.join(" ");
      if (verb === "visual")
        return message(
          fauxToolCall("html_render", {
            title: "Test page",
            html: "<h2>private sample</h2>",
            text: "Visible alternative",
          }),
          { stopReason: "toolUse" },
        );
      if (verb === "api") return call("api", text.startsWith("{") ? JSON.parse(text) : { method: text });
      if (verb === "ask") return call("ask", { question: text });
      if (verb === "sleep") return call("wait_until", { until: text });
      if (verb === "run") return call("shell", { command: text });
      if (verb === "background") return call("shell", { command: text, background: true });
      if (verb === "terminal") return call("terminal", text ? { shell: text } : {});
      if (verb === "edit") return call("edit", { path: "notes", text });
      if (verb === "patch")
        return call("patch", { path: "notes", oldText: words[0], text: words.slice(1).join(" ") });
      if (verb === "search") return call("search", { query: text });
      if (verb === "mcp") return message(fauxToolCall("mcp_sample", { text }), { stopReason: "toolUse" });
      if (["list", "read", "diff", "history"].includes(verb)) return call(verb, { path: text });
      return message("Echo " + last.content);
    }
    return message(
      "Received " +
        (typeof last.content !== "string" && "text" in last.content[0] ? last.content[0].text : ""),
    );
  };
  fake.setResponses(Array(128).fill(reply));
  return {
    provider: fake.provider,
    settings: {
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      billing: "none",
      data: "synthetic",
      requests: 6,
      tokens: 4096,
    },
  };
}

export function fixtures(sql: Sql, atomic: Atomic): Services & { compute: Service } {
  sql("CREATE TABLE IF NOT EXISTS trees (id TEXT PRIMARY KEY, revision INTEGER, notes TEXT)");
  sql("CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, receipt TEXT)");
  for (const id of ["a", "b"]) sql("INSERT OR IGNORE INTO trees VALUES (?,1,?)", id, id);
  const read = (id?: string | null) =>
    sql("SELECT * FROM trees WHERE id=?", id ?? null)[0] as { revision: number; notes: string };
  const receipt = (c: Operation): Receipt | null =>
    JSON.parse(String(sql("SELECT receipt FROM receipts WHERE key=?", c.key)[0]?.receipt ?? "null"));
  const save = (c: Operation, r: Receipt) => {
    sql("INSERT OR REPLACE INTO receipts VALUES (?,?)", c.key, JSON.stringify(r));
    return r;
  };
  const failed = (text: string): Receipt => ({ state: "failed", text });
  const ok = (text: string): Receipt => ({ state: "succeeded", text });
  const session = (id: string) =>
    ["a", "b", "files"].includes(id)
      ? {
          tree: id === "files" ? "a" : id,
          directory: "src",
          environment: "test",
          compute: id === "files" ? null : "small",
        }
      : null;
  function resolve({ tree, directory = "", environment, compute, computer, home, minimumRevision }: Resolve) {
    const row = read(tree);
    if (!row || row.revision < (minimumRevision ?? 0)) return null;
    return {
      home,
      tree,
      directory,
      environment: environment ?? null,
      compute: compute ?? null,
      ...(computer ? { computer } : {}),
      revision: row.revision,
    };
  }
  function describe({ target: t, name }: Operation) {
    return (
      name +
      " on " +
      t.tree +
      "/" +
      t.directory +
      " at revision " +
      t.revision +
      (name === "weave_shell" ? " (" + t.compute + ")" + (t.computer ? " on " + t.computer : "") : "")
    );
  }
  function start(c: Operation) {
    const stored = atomic<Receipt>(() => {
      const t = c.target;
      const row = read(t.tree);
      if (row.revision !== t.revision) return failed("Stale revision");
      const { path, text, command, query } = c.args as Record<string, string>;
      if (path && path !== "notes" && path !== ".") return failed("Missing file");
      switch (c.name) {
        case "weave_list":
          return ok("notes");
        case "weave_read":
          return { ...ok(row.notes), revision: row.revision };
        case "weave_history":
          return ok(String(row.revision));
        case "weave_diff":
          return ok("+" + row.notes);
        case "weave_search":
          return ok(row.notes.includes(query) ? "notes" : "No matches");
        case "weave_edit":
          sql("UPDATE trees SET notes=?,revision=revision+1 WHERE id=?", text, t.tree!);
          return save(c, { ...ok("Revision " + (row.revision + 1)), revision: row.revision + 1 });
        case "weave_shell":
          if (command === "uncertain") return { state: "unknown" };
          return save(c, { state: "publish", notes: row.notes + " " + command });
        default:
          return failed("Unexpected fixture tool");
      }
    });
    // Lose the reply after the provider has committed the command receipt.
    if (c.name === "weave_shell" && c.args.command === "lost" && stored.state === "publish")
      return new Promise<Receipt>(() => {});
    return stored;
  }
  const authorized = ({ target }: Operation) => !target.home || session(target.home)?.tree === target.tree;
  const compute: Service = {
    resolve,
    describe,
    start,
    authorized,
    reconcile: receipt,
    publish(c) {
      return atomic(() => {
        const prior = receipt(c);
        if (prior?.state !== "publish") return prior;
        if (c.args.command === "retry" && !prior.retried) {
          save(c, { ...prior, retried: true });
          return { state: "retry" };
        }
        const t = c.target;
        if (read(t.tree).revision !== t.revision) return save(c, failed("Publication conflict"));
        sql("UPDATE trees SET notes=?,revision=revision+1 WHERE id=?", prior.notes!, t.tree!);
        return save(c, { ...ok(prior.notes!), revision: t.revision! + 1 });
      });
    },
  };
  const resources = () =>
    ["a", "b"].flatMap((tree) => {
      const file = filesOnly(tree, tree, "Project " + tree.toUpperCase(), "src");
      return [
        file,
        ...execution(file, { id: "test", version: "1" }, "small", ["local"]),
        ...execution(file, { id: "build", version: "2" }, "large", ["builder"]),
      ];
    });
  return { session, resources, files: { resolve, describe, start, authorized, reconcile: receipt }, compute };
}

export async function connectedFixtures(sql: Sql, atomic: Atomic, caller: string) {
  const schema = obj({ text: str(), project: str() });
  const access = await Access.issue(
    { id: "sample", version: "1", broker: "fixture", account: "sample-identity" },
    {
      id: "fixture",
      connection: "sample",
      caller,
      version: "1",
      permission: {
        kind: "mcp",
        tool: "sample",
        alias: "mcp_sample",
        description: "Sample MCP tool",
        schema,
        fixed: { project: "fixture" },
      },
    },
    () => true,
  );
  const peer: McpPeer = {
    async request(method, params) {
      if (method === "tools/list") return { tools: [{ name: "sample", inputSchema: schema }] };
      const args = params.arguments as Record<string, string>;
      if (args.project !== "fixture") throw Error("Missing Project scope");
      return { content: [{ type: "text", text: method + " " + args.text }] };
    },
    safe: () => true,
  };
  const mcp = await mcpService(caller, [access], new Map([["fixture", async () => peer]]));
  return { ...fixtures(sql, atomic), mcp };
}
