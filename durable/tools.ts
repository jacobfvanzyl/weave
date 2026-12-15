import type { DatabaseSync } from "node:sqlite";
import type { Harness, TaskId } from "@earendil-works/pi-durable";
import type { Peer, ToolResponse } from "./legacy.ts";
import type { ToolSpec } from "./waits.ts";
type External = { task: TaskId; name: string; args: string; started: number; result: string | null };
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { setTimeout as delay } from "node:timers/promises";
import { ask, ready, result, unknown, waitingTools } from "./waits.ts";

export function tools(db: DatabaseSync, catalog: ToolSpec[]) {
  const insert = db.prepare("INSERT OR IGNORE INTO external(task,name,args) VALUES (?,?,?)");
  return waitingTools(catalog, (task, name, args) => insert.run(task, name, JSON.stringify(args)));
}

function output(reply: Partial<ToolResponse>) {
  const text = reply.content!.map((c) => (c.type === "text" ? c.text : JSON.stringify(c))).join("\n");
  return result(text, !!reply.isError);
}

async function invoke(call: External, peer: Peer, signal: AbortSignal) {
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

export async function deliver(
  db: DatabaseSync,
  task: TaskId,
  harness: Harness,
  peer: Peer,
  signal: AbortSignal,
) {
  const call = db.prepare("SELECT * FROM external WHERE task=?").get(task) as External | undefined;
  if (!call) return; // A clock wait wakes itself.
  let stored = call.result;
  if (!stored) {
    db.prepare("UPDATE external SET started=1 WHERE task=?").run(task);
    let reply;
    try {
      reply = await invoke(call, peer, signal);
    } catch (e) {
      signal.throwIfAborted();
      reply = unknown(
        call.name +
          " did not return a confirmed result. Outcome unknown. " +
          (e instanceof Error ? e.message : String(e)),
      );
    }
    signal.throwIfAborted();
    stored = JSON.stringify(reply);
    db.prepare("UPDATE external SET result=? WHERE task=?").run(stored, task);
  }
  await harness.signal(task, ready, "result", stored, context);
}
