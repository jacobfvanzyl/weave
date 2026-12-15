import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
// Only these scripted scenarios run in the probe. No API keys, MCP or network.
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxProvider,
  fauxAssistantMessage as message,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { obj, str } from "@earendil-works/pi-schema";

export const operation = {
  name: "dispatcher__start_operation",
  description: "Run the test operation on the fixture Host.",
  inputSchema: obj({ host: str(), name: str(), key: str() }),
};

const call = (name: string, args: Record<string, string>) =>
  message(fauxToolCall(name, args), { stopReason: "toolUse" });

export function model(host = "h-linux") {
  const models = createModels();
  const fake = fauxProvider();
  const reply: FauxResponseFactory = ({ messages }) => {
    const last = messages.at(-1)!;
    if (last.role === "user" && typeof last.content === "string") {
      if (last.content.startsWith("build ")) {
        return call(operation.name, { host, name: "build", key: last.content.slice(6) });
      }
      if (last.content.startsWith("sleep ")) {
        return call("weave_wait_until", { until: last.content.slice(6) });
      }
      return message("Echo " + last.content);
    }
    if (last.role !== "toolResult" || last.content[0].type !== "text")
      throw Error("Unexpected fixture input");
    const text = last.content[0].text;
    if (last.toolName === operation.name && !last.isError) {
      return call("weave_ask", { question: text + ". Approve release?" });
    }
    return message("Received " + text);
  };
  fake.setResponses(Array(16).fill(reply));
  models.setProvider(fake.provider);
  return { models, fake };
}
