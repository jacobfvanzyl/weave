import type { TaskId, JsonObject, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
export type ToolSpec = { name: string; description: string; inputSchema: Record<string, unknown> };
import { defineExtension, defineSignal, defineTool, createRegistry } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

export const ready = defineSignal({ name: "weave.result", version: 1, schema: str() });
type Output = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };
export const result = (
  text: string,
  isError = false,
  png?: string,
): { output: Output[]; isError: boolean } => ({
  output: [
    { type: "text" as const, text },
    ...(png ? [{ type: "image" as const, mimeType: "image/png", data: png }] : []),
  ],
  isError,
});
// Ask Pi to end the round rather than invite the model to issue the same effect
// again. The adapter also reports the uncertainty as a failed Weave turn.
export const unknown = (text: string) => ({ ...result(text, true), control: { terminate: true as const } });
export const ask = {
  name: "weave_ask",
  description: "Ask the person a question and wait for their answer.",
  inputSchema: obj({ question: str() }),
};
const sleep = (allowed: () => Promise<boolean>) =>
  defineTool({
    name: "weave_wait_until",
    description: "Wait until an ISO 8601 timestamp.",
    parameters: obj({ until: str() }),
    replay: "safe",
    async execute({ until }, api) {
      if (!(await allowed())) return result("Wait unavailable", true);
      const at = Date.parse(until);
      if (!Number.isFinite(at)) return result("Invalid timestamp", true);
      if (api.now() >= at) return result("Deadline reached");
      return { kind: "sleep", until: at, checkpoint: {} };
    },
  });

// Only this local phase is replay-safe. It records the intent and parks the
// task. No MCP call or human request runs until the park has committed.
export function waitingTools(
  catalog: ToolSpec[],
  record: (task: TaskId, name: string, args: JsonObject, api: ToolExecutionApi, ctx: Context) => unknown,
  canWait: () => Promise<boolean>,
) {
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
        await record(api.taskId, name, args as JsonObject, api, ctx);
        return { kind: "sleep", checkpoint: {}, signals: [ready.key("result")] };
      },
    }),
  );
  registry.install(defineExtension({ name: "weave", tools: [...calls, sleep(canWait)] }));
  return registry;
}
