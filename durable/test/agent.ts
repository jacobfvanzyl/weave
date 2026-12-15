import type { FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import {
  fauxAssistantMessage as message,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { serve } from "../acp.ts";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.env.WEAVE_DURABLE_DIR!;
writeFileSync(join(dir, "pid"), String(process.pid));
function provider() {
  const fake = fauxProvider(process.env.SLOW ? { tokensPerSecond: 10, tokenSize: { min: 1, max: 1 } } : {});
  const call = (name: string, args: Record<string, string>) =>
    message(fauxToolCall(name, args), { stopReason: "toolUse" });
  const reply: FauxResponseFactory = ({ messages }, options) => {
    appendFileSync(join(dir, "requests"), JSON.stringify({ max: options?.maxTokens, messages }) + "\n");
    const last = messages.at(-1)!;
    if (last.role === "user" && typeof last.content === "string") {
      if (last.content === "length") return message("incomplete", { stopReason: "length" });
      if (last.content === "ask") return call("weave_ask", { question: "Continue?" });
      if (last.content === "effect") return call("effect", {});
      if (last.content === "remote")
        return call("dispatcher__start_operation", { host: "h-home", name: "check", key: "check-1" });
      if (last.content === "list") return call("list_threads", {});
      if (last.content.startsWith("sleep "))
        return call("weave_wait_until", { until: last.content.slice(6) });
      if (last.content === "stream") return message("the initial partial response ".repeat(8));
    }
    return message("answer " + JSON.stringify(last.content));
  };
  fake.setResponses(Array(12).fill(reply));
  return fake.provider;
}
serve({
  provider,
  providerId: "faux",
  model: "faux-1",
  requests: Number(process.env.REQUESTS ?? 4),
  tokens: 4000,
});
