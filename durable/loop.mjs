import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { Harness } from "@earendil-works/pi-durable";
import { limit, open } from "./storage.mjs";
import { deliver, tools } from "./tools.mjs";

const text = (text) => ({ type: "text", text });
function input(prompt) {
  if (!prompt.every((p) => p.type === "text")) throw Error("Durable turns currently accept text only");
  return prompt.map((p) => p.text).join("\n");
}

// Only committed entries enter the Weave journal. A reconnect may replay the
// entire unfinished turn. Its entry and part IDs are stable across processes.
function publish(entry, peer) {
  if (entry.kind === "weave.steer") {
    peer.update(
      { steer: entry.data.tag },
      { sessionUpdate: "user_message_chunk", content: text(entry.data.text) },
    );
  }
  let part = 0;
  const send = (update) => peer.update({ event: entry.id + "/" + part++ }, update);
  const message = (value) => send({ sessionUpdate: "agent_message_chunk", content: text(value) });
  for (const m of entry.model ?? []) {
    if (m.role === "assistant") {
      if (["aborted", "error"].includes(m.stopReason)) {
        message("[Interrupted model attempt. Partial output is incomplete.]\n");
      }
      for (const block of m.content) {
        if (block.type === "text") message(block.text);
        if (block.type === "toolCall") {
          send({
            sessionUpdate: "tool_call",
            toolCallId: block.id,
            title: block.name,
            status: "in_progress",
            kind: "other",
            rawInput: block.arguments,
          });
        }
      }
    }
    if (m.role === "toolResult") {
      send({
        sessionUpdate: "tool_call_update",
        toolCallId: m.toolCallId,
        status: m.isError ? "failed" : "completed",
        content: m.content.filter((b) => b.type === "text").map((content) => ({ type: "content", content })),
      });
    }
  }
}

export async function run(session, config, peer, request, control) {
  const { turnId, cancelled } = request;
  const content = input(request.prompt);
  const { storage, db, release } = await open(session);
  let harness, watch;
  const stop = new AbortController();
  const active = new Set();
  try {
    const models = createModels();
    models.setProvider(config.provider());
    const model = models.getModel(config.providerId, config.model);
    if (!model) throw Error("Unknown durable model");
    let budget = db.prepare("SELECT * FROM turn WHERE id=?").get(turnId);
    if (!budget && db.prepare("SELECT 1 FROM turn WHERE done=0").get()) {
      throw Error("Another durable turn has not settled");
    }
    const catalog = budget ? JSON.parse(budget.tools) : (await peer.mcp("tools/list")).tools;
    limit(models, db, turnId, config.apiKey);
    harness = await Harness.open(
      storage,
      {
        models,
        registry: tools(db, catalog),
        settings: { retry: { maxRetries: 1 }, toolExecution: "sequential", steeringMode: "all" },
      },
      context,
    );
    const root = await harness.root(context, {
      agent: {
        model: { provider: config.providerId, modelId: config.model },
        instructions:
          "Use the Weave tools. Never repeat a call whose outcome is unknown. Report the uncertainty to the person.",
      },
    });
    if (!budget) {
      const last = (await root.entries({}, 1, undefined, context)).items[0];
      budget = db
        .prepare(
          `INSERT INTO turn(id,first_entry,requests,tokens,tools)
        VALUES (?,?,?,?,?) RETURNING *`,
        )
        .get(turnId, (last?.id ?? 0) + 1, config.requests, config.tokens, JSON.stringify(catalog));
    }
    // Observe changes as wakeups only. Fetch ordered history including everything
    // outside Pi's live window. A coalesced watch can never erase unseen output.
    let next = budget.first_entry;
    let uncertain = false;
    let truncated = false;
    let pending = Promise.resolve();
    const failure = Promise.withResolvers();
    function advance(view) {
      pending = pending.then(async () => {
        for (;;) {
          const page = await root.entries({ order: "ascending", minEntryId: next }, 64, undefined, context);
          for (const entry of page.items) {
            if (entry.byTaskId && entry.model?.some((m) => m.role === "toolResult" && m.isError)) {
              const call = db.prepare("SELECT result FROM external WHERE task=?").get(entry.byTaskId);
              if (call?.result && JSON.parse(call.result).control?.terminate) uncertain = true;
            }
            for (const m of entry.model ?? []) {
              if (m.role === "assistant") truncated = m.stopReason === "length";
            }
            publish(entry, peer);
            next = entry.id + 1;
          }
          if (!page.next) break;
        }
        for (const slot of view?.docs["pi.live"]?.tools ?? []) {
          if (slot.status !== "sleeping" || active.has(slot.taskId) || stop.signal.aborted) continue;
          active.add(slot.taskId);
          deliver(db, slot.taskId, harness, peer, stop.signal).catch((e) => {
            if (!stop.signal.aborted) failure.reject(e);
          });
        }
      });
      pending.catch(failure.reject);
      return pending;
    }

    control.cancel = async () => {
      stop.abort();
      await root.abort(context);
    };
    if (cancelled || control.cancelled) {
      await control.cancel();
      db.prepare("UPDATE turn SET done=1 WHERE id=?").run(turnId);
      return { stopReason: "cancelled" };
    }
    watch = await root.watch(context);
    await advance(watch.value);
    watch.start((call) => (call.kind === "value" ? advance(call.value) : undefined));
    const submission = await root.submit(
      { type: "input", content, requestId: turnId, whenBusy: "reject" },
      context,
    );
    control.steer = async (prompt, tag) => {
      const value = input(prompt);
      try {
        await root.submit(
          {
            type: "input",
            content: value,
            whenBusy: "steer",
            whenIdle: "reject",
            requestId: turnId + "/steer/" + tag,
            entry: { kind: "weave.steer", data: { tag, text: value } },
          },
          context,
        );
        return { outcome: "injected" };
      } catch (error) {
        if (error.name === "ConversationIdle") return { outcome: "promptRequired" };
        throw error;
      }
    };
    control.ready.resolve();
    if (control.cancelled) await control.cancel();
    harness.resume();
    const settled = await Promise.race([submission.wait(context), failure.promise]);
    await watch.stop();
    watch = undefined;
    await advance();
    db.prepare("UPDATE turn SET done=1 WHERE id=?").run(turnId);
    if (control.cancelled || settled.reason === "aborted") return { stopReason: "cancelled" };
    if (uncertain)
      throw Error("Incomplete durable turn: tool outcome unknown. Inspect its receipt before retrying.");
    if (settled.status !== "done") {
      const used = db.prepare("SELECT spent FROM turn WHERE id=?").get(turnId);
      throw Error(
        "Incomplete durable turn: " +
          settled.reason +
          (used.spent >= budget.requests ? " (request budget exhausted)" : ""),
      );
    }
    return { stopReason: truncated ? "max_tokens" : "end_turn" };
  } finally {
    stop.abort();
    try {
      await watch?.stop();
      if (harness) await harness.close(context);
      else await storage.close(context);
    } finally {
      release();
    }
  }
}
