// Evaluation only. An unmodified Codex App Server owns its model session,
// authentication, messages and loop. Supply only the comparison's tools.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compile } from "../../durable/node_modules/@earendil-works/pi-schema/dist/index.js";
import { fileRead, relativePath } from "../../durable/native/file-policy.ts";
import { catalog } from "../../durable/native/tools.ts";
import { ask } from "../../durable/waits.ts";
import { workspace, instructions, tools } from "../../durable/agent/workspace.ts";

export async function codex({ project, dir, model, config, prompt, answer, record, signal, checkOnly }) {
  const db = new DatabaseSync(":memory:");
  const services = await workspace(project, (q, ...a) => db.prepare(q).all(...a));
  const specs = [ask, ...catalog(services).filter((t) => tools(project).includes(t.name))];
  const validators = new Map(specs.map((t) => [t.name, compile(t.inputSchema)]));
  const controller = new AbortController();
  const lifetime = AbortSignal.any([controller.signal, signal]);
  const proc = spawn(
    "codex",
    [
      "--disable",
      "hooks",
      "--disable",
      "memories",
      "--disable",
      "external_agent_memory_import",
      "--disable",
      "apps",
      "--disable",
      "plugins",
      "app-server",
      "--stdio",
      "--log-dir",
      join(dir, "logs"),
    ],
    {
      cwd: dir,
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        HOME: process.env.HOME,
        USER: process.env.USER,
        PATH: "/usr/local/bin:/usr/bin:/bin",
        LANG: "C.UTF-8",
      },
    },
  );
  const exited = once(proc, "close");
  const done = Promise.withResolvers();
  const waiting = new Map(),
    usage = new Map();
  let seq = 0,
    id,
    turnId,
    minimum,
    totals,
    updates = 0,
    final = "",
    reason = "",
    finished = false;
  let serial = Promise.resolve();
  function send(packet) {
    if (!proc.stdin.destroyed) proc.stdin.write(JSON.stringify(packet) + "\n");
  }
  function call(method, params) {
    const result = Promise.withResolvers();
    waiting.set(++seq, { ...result, method });
    send({ id: seq, method, params });
    return result.promise;
  }
  function end(status) {
    if (finished) return;
    finished = true;
    reason = status;
    controller.abort();
    if (status !== "completed" && id && turnId)
      send({ id: ++seq, method: "turn/interrupt", params: { threadId: id, turnId } });
    for (const w of waiting.values()) w.reject(Error("Comparison interrupted"));
    waiting.clear();
    done.resolve();
  }
  const calls = new Map();
  async function invoke(p) {
    const { tool: name, arguments: args, callId } = p;
    if (
      checkOnly ||
      !validators.get(name)?.check(args) ||
      p.namespace ||
      p.threadId !== id ||
      (turnId && p.turnId !== turnId)
    )
      throw Error("Unexpected tool");
    if (lifetime.aborted) throw Error("Expired");
    if (name === ask.name) {
      record({ kind: "question" });
      return { state: "succeeded", text: answer };
    }
    const shell = name === "weave_shell";
    const service = shell ? services.compute : services.files;
    record({ kind: "tool", name, args });
    const fail = (text) => ({ state: "failed", text });
    if (!shell && args.path !== undefined && !relativePath(args.path))
      return fail("Use a path inside the working tree");
    const target = service.resolve({ ...services.defaults, home: null, name, args });
    if (!target) return fail("Target unavailable");
    Object.assign(target, await service.pin(target));
    const expected = args.expectedRevision ?? minimum;
    if (!fileRead(name) && expected != null && target.revision !== expected)
      return fail("Working Tree changed. Read the current revision before editing.");
    const op = { service: shell ? "compute" : "files", name, args, target, key: callId, callId };
    if (!(await service.authorized(op))) return fail("Original grant unavailable");
    if (!fileRead(name)) record({ kind: "approval", name });
    const receipt = await service.start(op, lifetime);
    if (receipt.revision) minimum = Math.max(receipt.revision, minimum ?? 0);
    return receipt;
  }
  async function tool(packet) {
    if (finished) return;
    const p = packet.params;
    const hash = JSON.stringify([p.tool, p.arguments]);
    const prior = calls.get(p.callId);
    if (prior && prior.hash !== hash) throw Error("Conflicting call");
    const result = prior?.result ?? (await invoke(p));
    calls.set(p.callId, { hash, result });
    record({ kind: "result", name: p.tool, state: result.state });
    if (result.state === "unknown") return end("unknown operation");
    send({
      id: packet.id,
      result: {
        success: result.state === "succeeded",
        contentItems: [{ type: "inputText", text: result.text }],
      },
    });
  }
  function message(line) {
    const packet = JSON.parse(line);
    const { method, params: p } = packet;
    if (!method) {
      const w = waiting.get(packet.id);
      if (!w) return;
      waiting.delete(packet.id);
      if (packet.error) w.reject(Error("Codex rejected " + w.method));
      else w.resolve(packet.result);
      return;
    }
    if (finished) return;
    if (packet.id !== undefined) {
      if (method !== "item/tool/call" || !id) return end("unexpected host request");
      serial = serial.then(() => tool(packet)).catch(() => end("tool protocol failure"));
      return;
    }
    if (!id || p?.threadId !== id) return;
    if (method === "rawResponse/completed") {
      usage.set(p.responseId, p.usage);
      record({ kind: "response", number: usage.size });
      if (usage.size >= config.requests || p.usage?.outputTokens > config.output)
        end("response budget exceeded");
    }
    if (method === "thread/tokenUsage/updated") {
      totals = p.tokenUsage;
      updates++;
      if (!usage.size) record({ kind: "usage", number: updates });
      if ((!usage.size && updates >= config.requests) || totals.last.outputTokens > config.output)
        end("response budget exceeded");
    }
    if (method === "item/completed" && p.item.type === "agentMessage") final = p.item.text;
    if (method === "turn/completed") end(p.turn.status);
    if (method === "model/rerouted") end("model reroute");
  }
  proc.on("error", () => end("process failure"));
  proc.on("close", () => end("process exited"));
  proc.stdin.on("error", () => end("transport failure"));
  signal.addEventListener("abort", () => end("time limit"), { once: true });
  createInterface({ input: proc.stdout }).on("line", (line) => {
    try {
      message(line);
    } catch {
      end("invalid response");
    }
  });
  try {
    await call("initialize", {
      clientInfo: { name: "local_evaluation", version: "1" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized", params: {} });
    const r = await call("thread/start", {
      cwd: project.root,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      environments: [],
      isolatedDynamicTools: true,
      allowProviderModelFallback: false,
      experimentalRawEvents: true,
      useSearchMcp: false,
      model,
      config: { model_reasoning_effort: config.effort, web_search: "disabled" },
      baseInstructions: "Use Weave tools. Never repeat an uncertain operation.",
      developerInstructions: await instructions(project, config),
      dynamicTools: specs.map((t) => ({ type: "function", ...t })),
    });
    if (
      !r.isolatedDynamicTools ||
      !r.thread.ephemeral ||
      r.thread.projectId ||
      r.instructionSources.length ||
      r.sandbox.type !== "readOnly" ||
      r.approvalPolicy !== "never" ||
      realpathSync(r.cwd) !== project.root ||
      r.model !== model ||
      r.modelProvider !== "openai" ||
      r.reasoningEffort !== config.effort ||
      r.serviceTier
    )
      throw Error("Codex isolation or configuration mismatch");
    id = r.thread.id;
    record({ kind: "verified", model: r.model, effort: r.reasoningEffort, isolated: true });
    const { turn } = await call("turn/start", {
      threadId: id,
      model,
      effort: config.effort,
      input: [{ type: "text", text: prompt, text_elements: [] }],
    });
    turnId = turn.id;
    await done.promise;
    return {
      status: reason,
      final,
      requests: usage.size || updates,
      raw: usage.size,
      updates,
      usage: totals?.total,
      contextWindow: totals?.modelContextWindow,
    };
  } finally {
    controller.abort();
    proc.stdin.end();
    proc.kill();
    const timer = setTimeout(() => proc.kill("SIGKILL"), 3000);
    await exited.catch(() => {});
    clearTimeout(timer);
    await serial;
    db.close();
  }
}
