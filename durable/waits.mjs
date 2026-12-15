import { defineExtension, defineSignal, defineTool, createRegistry } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export const ready = defineSignal({ name: "weave.result", version: 1, schema: str() });
export const result = (text, isError = false) => ({ output: [{ type: "text", text }], isError });
// Ask Pi to end the round rather than invite the model to issue the same effect
// again. The adapter also reports the uncertainty as a failed Weave turn.
export const unknown = (text) => ({ ...result(text, true), control: { terminate: true } });
export const ask = {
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
export function waitingTools(catalog, record) {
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
        await record(api.taskId, name, args, api, ctx);
        return { kind: "sleep", checkpoint: {}, signals: [ready.key("result")] };
      },
    }),
  );
  registry.install(defineExtension({ name: "weave", tools: [...calls, sleep] }));
  return registry;
}
