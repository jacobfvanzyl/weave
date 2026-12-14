import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { defineExtension, defineSignal, defineTool, createRegistry } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { setTimeout as delay } from "node:timers/promises";

const ready = defineSignal({ name: "weave.result", version: 1, schema: str() });
const result = (text, isError = false) => ({ output: [{ type: "text", text }], isError });
// Ask Pi to end the round rather than invite the model to issue the same effect
// again. The adapter also reports the uncertainty as a failed Weave turn.
const unknown = (text) => ({ ...result(text, true), control: { terminate: true } });
const ask = {
  name: "weave_ask",
  description: "Ask the person a question and wait for their answer.",
  inputSchema: obj({ question: str() }),
};
const sleep = defineTool({
  name: "weave_wait_until",
  description: "Wait until an ISO 8601 timestamp.",
  parameters: obj({ until: str() }),
  replay: "safe",
  async execute({ until }, api) {
    const at = Date.parse(until);
    if (!Number.isFinite(at)) return result("Invalid timestamp", true);
    if (api.now() >= at) return result("Deadline reached");
    return { kind: "sleep", until: at, checkpoint: {} };
  },
});

// Only this local phase is replay-safe. It records the intent and parks the
// task. No MCP call or human request runs until the park has committed.
export function tools(db, catalog) {
  const registry = createRegistry();
  const calls = [ask, ...catalog].map(({ name, description, inputSchema }) =>
    defineTool({
      name,
      description,
      parameters: inputSchema,
      replay: "safe",
      async execute(args, api, ctx) {
        const state = await api.readSignal(ready, "result", ctx);
        if (state?.kind === "value") return JSON.parse(state.value);
        db.prepare("INSERT OR IGNORE INTO external(task,name,args) VALUES (?,?,?)").run(
          api.taskId,
          name,
          JSON.stringify(args),
        );
        return { kind: "sleep", checkpoint: {}, signals: [ready.key("result")] };
      },
    }),
  );
  registry.install(defineExtension({ name: "weave", tools: [...calls, sleep] }));
  return registry;
}

function output(reply) {
  const text = reply.content.map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
  return result(text, !!reply.isError);
}

async function invoke(call, peer, signal) {
  const args = JSON.parse(call.args);
  if (call.name === ask.name) {
    const answer = await peer.ask(call.task, args.question);
    return answer.action === "accept" ? result(answer.content.answer) : result("Question dismissed", true);
  }
  const operation = call.name === "dispatcher__start_operation";
  if (call.started && !operation) {
    return unknown("Interrupted during " + call.name + ". Outcome unknown. Do not repeat this call.");
  }
  // An operation has a durable receipt. Never invent a fresh key on recovery.
  let name = call.name;
  let input = args;
  if (operation && call.started) {
    name = "dispatcher__get_operation";
    input = { host: args.host, key: args.key };
  }
  for (;;) {
    signal.throwIfAborted();
    const reply = output(await peer.mcp("tools/call", { name, arguments: input }));
    if (!operation) return reply;
    if (reply.isError)
      return unknown(
        "Operation could not be confirmed. Check the same Host and key. " + reply.output[0].text,
      );
    const status = JSON.parse(reply.output[0].text);
    if (status.state === "unknown") return unknown("Operation outcome unknown. " + reply.output[0].text);
    if (!["running", "cancelling"].includes(status.state)) return reply;
    name = "dispatcher__get_operation";
    input = { host: args.host, key: args.key };
    await delay(1000, undefined, { signal });
  }
}

export async function deliver(db, task, harness, peer, signal) {
  const call = db.prepare("SELECT * FROM external WHERE task=?").get(task);
  if (!call) return; // A clock wait wakes itself.
  let stored = call.result;
  if (!stored) {
    db.prepare("UPDATE external SET started=1 WHERE task=?").run(task);
    let reply;
    try {
      reply = await invoke(call, peer, signal);
    } catch (e) {
      signal.throwIfAborted();
      reply = unknown(call.name + " did not return a confirmed result. Outcome unknown. " + e.message);
    }
    signal.throwIfAborted();
    stored = JSON.stringify(reply);
    db.prepare("UPDATE external SET result=? WHERE task=?").run(stored, task);
  }
  await harness.signal(task, ready, "result", stored, context);
}
