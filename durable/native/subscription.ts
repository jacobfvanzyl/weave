import { createModels } from "@earendil-works/pi-ai/models";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { CredentialStore } from "@earendil-works/pi-ai";
import type { Grant } from "./types.ts";

const id = "openai-codex";
const unavailable = () => new Error("Weave subscription unavailable. Dedicated sign-in required.");

export function subscription(credentials: CredentialStore, provider = openaiCodexProvider()) {
  const models = createModels({
    credentials,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(provider);
  return {
    async login(show: (url: string, code: string) => void, signal = AbortSignal.timeout(15 * 60 * 1000)) {
      await models.login(id, "oauth", {
        signal,
        async prompt(prompt) {
          if (prompt.type === "select" && prompt.options.some((opt) => opt.id === "device_code"))
            return "device_code";
          throw unavailable();
        },
        notify(event) {
          if (event.type === "device_code") {
            if (
              event.verificationUri !== "https://auth.openai.com/codex/device" ||
              !/^[0-9A-Za-z-]{4,32}$/.test(event.userCode)
            )
              throw unavailable();
            show(event.verificationUri, event.userCode);
          }
        },
      });
    },
    grant(): Grant {
      return {
        provider,
        subscription: credentials,
        settings: {
          model: { provider: id, modelId: "gpt-6.3-astra" },
          thinkingLevel: "medium",
          billing: "subscription",
          data: "send-to-provider",
          requests: 24,
          tokens: 98304,
        },
      };
    },
  };
}
