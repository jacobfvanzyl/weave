import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Grant, Placement } from "./types.ts";
import { createModels } from "@earendil-works/pi-ai/models";

// Install one pre-authorized provider. No ambient key lookup or fallback.
// Only the non-secret configuration is bound to the private checkpoint.
export function configure({ provider, apiKey, settings }: Grant, placement: Placement) {
  const { thinkingLevel, requests, tokens, billing, data } = settings;
  const model = { provider: settings.model.provider, modelId: settings.model.modelId };
  if (
    !Number.isSafeInteger(requests) ||
    requests < 1 ||
    !Number.isSafeInteger(tokens) ||
    tokens / requests < 16
  )
    throw Error("Explicit per-turn limits required");
  const fixture = model.provider === "faux" && billing === "none" && data === "synthetic" && !apiKey;
  const paid =
    placement === "local" &&
    model.provider === "openai" &&
    billing === "api" &&
    data === "send-to-provider" &&
    typeof apiKey === "string" &&
    apiKey.trim();
  if (!fixture && !paid) throw Error("Unsupported placement or model grant");
  const models = createModels();
  models.setProvider(provider);
  if (!models.getModel(model.provider, model.modelId)) throw Error("Unknown model");
  const stream = models.streamSimple.bind(models);
  const maxTokens = Math.floor(tokens / requests);
  return {
    binding: { model, thinkingLevel, requests, tokens, billing, data, placement },
    agent: { model, thinkingLevel, instructions: "Use Weave tools. Never repeat an uncertain operation." },
    install(reserve: () => Promise<boolean>) {
      models.streamSimple = (m, context, options) => {
        // Pi consumes the iterator before calling result(). Reserve durably
        // before opening the provider stream, including on a recovered run.
        let events: ReturnType<typeof stream>;
        const deferred = createAssistantMessageEventStream();
        deferred[Symbol.asyncIterator] = async function* () {
          if (!(await reserve())) throw Error("Request limit reached");
          if (options?.signal?.aborted) throw Error("Request aborted");
          events = stream(m, context, {
            ...options,
            apiKey,
            maxTokens,
            maxRetries: 0,
            async onPayload(body, model) {
              const payload = (await options?.onPayload?.(body, model)) ?? body;
              return paid ? { ...(payload as object), max_output_tokens: maxTokens } : payload;
            },
          });
          yield* events;
        };
        deferred.result = () => events.result();
        return deferred;
      };
      return models;
    },
  };
}
