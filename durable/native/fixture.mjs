// Synthetic providers for the native contract suite. Never execute input.
import {
  fauxAssistantMessage as message,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";
import { mcpService } from "./tools.mjs";

export function grant(options) {
  const fake = fauxProvider(options);
  const call = (name, args) => message(fauxToolCall("weave_" + name, args), { stopReason: "toolUse" });
  function reply({ messages }) {
    const last = messages.at(-1);
    if (last.role === "user") {
      const [verb, ...words] = last.content.split(" ");
      const text = words.join(" ");
      if (verb === "ask") return call("ask", { question: text });
      if (verb === "sleep") return call("wait_until", { until: text });
      if (verb === "run") return call("shell", { command: text });
      if (verb === "edit") return call("edit", { path: "notes", text });
      if (verb === "search") return call("search", { query: text });
      if (verb === "mcp") return call("sample", { text });
      if (["list", "read", "diff", "history"].includes(verb)) return call(verb, { path: text });
      return message("Echo " + last.content);
    }
    return message("Received " + last.content[0].text);
  }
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

export function fixtures(sql, atomic) {
  sql("CREATE TABLE IF NOT EXISTS trees (id TEXT PRIMARY KEY, revision INTEGER, notes TEXT)");
  sql("CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, receipt TEXT)");
  for (const id of ["a", "b"]) sql("INSERT OR IGNORE INTO trees VALUES (?,1,?)", id, id);
  const read = (id) => sql("SELECT * FROM trees WHERE id=?", id)[0];
  const receipt = (c) =>
    JSON.parse(sql("SELECT receipt FROM receipts WHERE key=?", c.key)[0]?.receipt ?? "null");
  const save = (c, r) => {
    sql("INSERT OR REPLACE INTO receipts VALUES (?,?)", c.key, JSON.stringify(r));
    return r;
  };
  const failed = (text) => ({ state: "failed", text });
  const ok = (text) => ({ state: "succeeded", text });
  const session = (id) =>
    ["a", "b", "files"].includes(id)
      ? {
          tree: id === "files" ? "a" : id,
          directory: "src",
          environment: "test",
          compute: id === "files" ? null : "small",
        }
      : null;
  function resolve({ tree, directory = "", environment, compute, home, minimumRevision }) {
    const row = read(tree);
    if (!row || row.revision < (minimumRevision ?? 0)) return null;
    return {
      home,
      tree,
      directory,
      environment: environment ?? null,
      compute: compute ?? null,
      revision: row.revision,
    };
  }
  function describe({ target: t, name }) {
    return (
      name +
      " on " +
      t.tree +
      "/" +
      t.directory +
      " at revision " +
      t.revision +
      (name === "weave_shell" ? " (" + t.compute + ")" : "")
    );
  }
  function start(c) {
    const stored = atomic(() => {
      const t = c.target;
      const row = read(t.tree);
      if (row.revision !== t.revision) return failed("Stale revision");
      const { path, text, command, query } = c.args;
      if (path && path !== "notes" && path !== ".") return failed("Missing file");
      switch (c.name) {
        case "weave_list":
          return ok("notes");
        case "weave_read":
          return ok(row.notes);
        case "weave_history":
          return ok(String(row.revision));
        case "weave_diff":
          return ok("+" + row.notes);
        case "weave_search":
          return ok(row.notes.includes(query) ? "notes" : "No matches");
        case "weave_edit":
          sql("UPDATE trees SET notes=?,revision=revision+1 WHERE id=?", text, t.tree);
          return save(c, { ...ok("Revision " + (row.revision + 1)), revision: row.revision + 1 });
        case "weave_shell":
          if (command === "uncertain") return { state: "unknown" };
          return save(c, { state: "publish", notes: row.notes + " " + command });
      }
    });
    // Lose the reply after the provider has committed the command receipt.
    if (c.name === "weave_shell" && c.args.command === "lost" && stored.state === "publish")
      return new Promise(() => {});
    return stored;
  }
  const authorized = ({ target }) => !target.home || session(target.home)?.tree === target.tree;
  const compute = {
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
        sql("UPDATE trees SET notes=?,revision=revision+1 WHERE id=?", prior.notes, t.tree);
        return save(c, { ...ok(prior.notes), revision: t.revision + 1 });
      });
    },
  };
  const mcp = mcpService(
    [{ name: "weave_sample", description: "Sample MCP tool", inputSchema: obj({ text: str() }) }],
    { mcp: (method, p) => ({ content: [{ type: "text", text: method + " " + p.arguments.text }] }) },
    "sample",
  );
  return { session, files: { resolve, describe, start, authorized, reconcile: receipt }, compute, mcp };
}
