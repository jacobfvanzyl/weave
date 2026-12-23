import { randomUUID } from "node:crypto";
import { createInterface, clearLine, cursorTo } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { discover } from "./rex.mjs";
import { check, directory, frames, request, save, uuid } from "./wire.mjs";

const safe = (text) => String(text).replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ");
const short = (key) => key.split("/").at(-1).slice(0, 8);
function unique(entries, match) {
  const hits = entries.filter(match);
  check(hits.length === 1, "unknown or ambiguous selection");
  return hits[0];
}

export function projects(routes) {
  const groups = new Map();
  for (const route of routes) {
    for (const project of route.projects || []) {
      if (!groups.has(project.group)) groups.set(project.group, []);
      groups.get(project.group).push({ route, project });
    }
  }
  return groups;
}

export function listing(routes, filter = "") {
  const lines = ["WEAVE   /   Projects"];
  for (const [key, origins] of projects(routes)) {
    const rows = [];
    for (const { route: r, project: p } of origins) {
      const threads = r.threads.filter((t) => t.project === p.id).sort((a, b) => b.updated - a.updated);
      rows.push("  + " + short(p.id) + "  " + r.name + " · Codex · " + p.cwd + (r.error ? " [cached]" : ""));
      for (const t of threads)
        rows.push(
          "    " +
            short(t.ref) +
            "  " +
            (t.status === "waiting" ? "! " : "") +
            t.status +
            "  " +
            t.title +
            (t.parent ? "  ↳ " + short(t.parent) : "") +
            (t.detached ? " [history only]" : ""),
        );
    }
    const block = [origins[0].project.name + "   " + key, ...rows].join("\n");
    if (block.toLowerCase().includes(filter.toLowerCase())) lines.push("", block);
  }
  lines.push("", "Connections");
  for (const r of routes)
    lines.push(
      "  " +
        r.label +
        " · " +
        (r.error || r.name + " / " + r.platform + " / " + r.capabilities.harness) +
        (r.warning ? " · " + r.warning : "") +
        (r.owner ? " · " + r.owner : ""),
    );
  return lines.join("\n");
}

export function snapshot(frame) {
  const find = (type) => frame.events.find((e) => e.type === type);
  return {
    messages: find("MESSAGES_SNAPSHOT").messages,
    live: find("STATE_SNAPSHOT").snapshot.weave,
    pending: find("RUN_FINISHED")?.outcome.interrupts?.[0],
  };
}

export function transcript(route, frame) {
  const { messages, live, pending } = snapshot(frame);
  const lines = [
    route.name + " · Codex " + (frame.provider?.model || "") + " · " + frame.status,
    frame.ref,
    frame.provider?.cwd || "",
    frame.parent ? "Parent " + frame.parent : "",
  ];
  for (const m of messages) lines.push(m.role + "   " + (m.content ?? m.toolCalls[0].function.name + "()"));
  if (live.partial) lines.push("…   " + live.partial.text);
  if (live.operation && !pending)
    lines.push("Operation " + live.operation.id + " · " + live.operation.description);
  if (live.child) lines.push("Child " + live.child);
  if (live.uncertain) lines.push("Outcome unknown · " + JSON.stringify(live.uncertain));
  if (pending)
    lines.push(
      "",
      "Approval required · " + route.name + " / Codex",
      live.operation.description,
      "Request " + pending.id,
      "/yes " + short(pending.id) + "   or   /no " + short(pending.id),
    );
  return lines.join("\n");
}

export class Navigator {
  routes = [];
  constructor(home, server) {
    this.home = home;
    this.server = server;
  }
  async refresh() {
    const routes = await discover(this.home, this.server);
    for (const r of routes) {
      if (!r.error) continue;
      const old = this.routes.find((x) => x.rex === r.rex && x.owner);
      if (old)
        Object.assign(r, { owner: old.owner, projects: old.projects, threads: old.threads, name: old.name });
    }
    this.routes = routes;
    return routes;
  }
  route(owner) {
    const r = unique(this.routes, (r) => r.owner === owner);
    check(!r.error, r.error);
    return r;
  }
  select(key) {
    return unique(
      this.routes.flatMap((r) => r.threads || []),
      (t) => t.ref === key || short(t.ref) === key,
    ).ref;
  }
  async send(owner, command, key = randomUUID()) {
    check(uuid(key), "invalid key");
    const { path } = this.route(owner);
    const q = { ...command, key, owner };
    // A private outbox survives a client exit between write and receipt.
    save(this.home + "/sent-" + key, q);
    try {
      return await request(path, q);
    } catch (error) {
      if (error.rejected) throw error;
      throw Error("Outcome unknown. Reconcile with /receipt " + owner + " " + key);
    }
  }
  create(key, text) {
    const { route, project } = unique(
      [...projects(this.routes).values()].flat(),
      (x) => x.project.id === key || short(x.project.id) === key,
    );
    return this.send(route.owner, { op: "new", project: project.id, text });
  }
  async *follow(ref, signal) {
    const owner = ref.split("/")[0];
    let cursor = 0;
    while (!signal?.aborted) {
      try {
        const r = this.route(owner);
        for await (const frame of frames(r.path, { op: "watch", owner, ref, cursor }, signal)) {
          check(frame.ref === ref && frame.cursor >= cursor, "wrong Thread or stale cursor");
          cursor = frame.cursor;
          yield { route: r, frame };
        }
      } catch (error) {
        if (signal?.aborted) return;
        yield { offline: error.message };
        await delay(900);
        if (!signal?.aborted) await this.refresh();
      }
    }
  }
}

async function main() {
  const [root, server, action, ...args] = process.argv.slice(2);
  const nav = new Navigator(directory(root), server === "-" ? undefined : server);
  await nav.refresh();
  if (action === "catalog") return console.log(JSON.stringify(nav.routes));
  if (action === "read") {
    const ref = nav.select(args[0]);
    const owner = ref.split("/")[0];
    return console.log(JSON.stringify(await request(nav.route(owner).path, { op: "watch", owner, ref })));
  }
  if (action === "decide") {
    const [ref, turn, requestId, decision, key] = args;
    check(
      uuid(requestId) && uuid(key) && ["yes", "no"].includes(decision),
      "expected REF TURN REQUEST yes|no KEY",
    );
    const receipt = await nav.send(
      ref.split("/")[0],
      { op: "answer", ref, turn, request: requestId, approved: decision === "yes" },
      key,
    );
    return console.log(JSON.stringify(receipt));
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout, prompt: "› " });
  let view,
    current,
    online,
    last = "";
  function render(text, replace = true) {
    if (process.stdout.isTTY) {
      clearLine(process.stdout, 0);
      cursorTo(process.stdout, 0);
      if (replace) process.stdout.write("\x1b[2J\x1b[H");
    }
    console.log(text.split("\n").map(safe).join("\n"));
    rl.prompt(true);
  }
  const menu = "/list [search]   /new CHECKOUT prompt   /open THREAD   /stop   /quit";
  async function attach(ref) {
    view?.abort();
    const controller = (view = new AbortController());
    online = false;
    current = undefined;
    last = "";
    for await (const { route, frame, offline } of nav.follow(ref, controller.signal)) {
      if (controller.signal.aborted) return;
      online = !!frame;
      if (frame) {
        current = frame;
        last = transcript(route, frame);
      }
      render(last + (offline ? "\nUNAVAILABLE · cached only · " + offline : "") + "\n\n" + menu);
    }
  }
  async function command(line) {
    const [cmd, key, ...rest] = line.trim().split(/\s+/);
    if (cmd === "/quit") return rl.close();
    if (cmd === "/list") {
      view?.abort();
      current = undefined;
      return render(listing(await nav.refresh(), line.slice(5).trim()) + "\n\n" + menu);
    }
    if (cmd === "/open") return void attach(nav.select(key));
    if (cmd === "/new") {
      const receipt = await nav.create(key, rest.join(" "));
      return void attach(receipt.ref);
    }
    if (cmd === "/receipt") {
      const r = await request(nav.route(key).path, { op: "receipt", owner: key, key: rest[0] });
      return render(JSON.stringify(r), false);
    }
    check(current && online, "open a live Thread first");
    const { ref, turn } = current;
    let q;
    if (cmd === "/stop") q = { op: "stop", ref, turn };
    else if (cmd === "/yes" || cmd === "/no") {
      const { pending } = snapshot(current);
      check(pending && (pending.id === key || short(pending.id) === key) && !rest.length, "stale request");
      q = { op: "answer", ref, turn, request: pending.id, approved: cmd === "/yes" };
    } else {
      check(!cmd.startsWith("/"), "unknown command");
      q = { op: "say", ref, text: line };
    }
    await nav.send(ref.split("/")[0], q);
  }
  rl.on("close", () => view?.abort());
  rl.on("line", (line) => command(line).catch((e) => render(e.message, false)));
  if (action === "open") await attach(nav.select(args[0]));
  else if (action === "new") await command("/new " + args.join(" "));
  else render(listing(nav.routes) + "\n\n" + menu);
}
if (import.meta.main) await main();
