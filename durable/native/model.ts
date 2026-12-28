import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { interactive, failures } from "./interactive.ts";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { BoundTemplate, Grant, Inference, Placement, AgentScope } from "./types.ts";
import { createModels, getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";

// Install one pre-authorized provider. No ambient key lookup or fallback.
// Only the non-secret configuration is bound to the private checkpoint.
export function configure(
  { provider, apiKey, settings, subscription, brokered, choices }: Grant,
  placement: Placement,
) {
  const { thinkingLevel, requests, tokens, billing, data } = settings;
  const model = { provider: settings.model.provider, modelId: settings.model.modelId };
  const personal = requests === null && tokens === null;
  if (
    !personal &&
    (requests === null ||
      tokens === null ||
      !Number.isSafeInteger(requests) ||
      requests < 1 ||
      !Number.isSafeInteger(tokens) ||
      tokens / requests < 16)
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
  const subscribed =
    placement === (brokered ?? "local") &&
    (brokered
      ? model.provider === "openai" && provider.baseUrl === "https://api.openai.com/v1"
      : model.provider === "openai-codex") &&
    provider.id === model.provider &&
    provider.auth.oauth?.isSubscription === true &&
    billing === "subscription" &&
    data === "send-to-provider" &&
    !apiKey &&
    !!subscription &&
    !provider.auth.apiKey;
  if (subscription || brokered ? !subscribed : !fixture && !paid)
    throw Error("Unsupported placement or model grant");
  if (personal && (!subscribed || brokered !== "local" || !choices))
    throw Error("Only the local Agent can omit model budgets");
  const models = createModels({
    credentials: subscription,
    authContext: { env: async () => undefined, fileExists: async () => false },
  });
  models.setProvider(provider);
  const selected = models.getModel(model.provider, model.modelId);
  if (!selected) throw Error("Unknown model");
  if (brokered && !getSupportedThinkingLevels(selected).includes(thinkingLevel))
    throw Error("Unsupported reasoning effort");
  const stream = models.streamSimple.bind(models);
  return {
    binding: { model, thinkingLevel, requests, tokens, billing, data, placement },
    agent: { model, thinkingLevel, instructions: "Use Weave tools. Never repeat an uncertain operation." },
    install(
      reserve: () => Promise<
        false | { template?: BoundTemplate["definition"]; standing?: string; inference?: Inference }
      >,
      available: (name: string) => boolean = () => true,
      scope?: AgentScope,
    ) {
      if (personal && scope) throw Error("Application budget required");
      models.streamSimple = (m, context, options) => {
        // Generation iterates the stream. Pi compaction calls result() directly.
        // Both paths share a single reservation and transport, even after a crash.
        let pending: Promise<ReturnType<typeof stream>> | undefined;
        const deferred = createAssistantMessageEventStream();
        const retry = personal ? interactive(reserve) : undefined;
        const start = async () => {
          const reservation = await reserve();
          if (!reservation) throw Error("Request limit reached");
          const policy = reservation.template;
          // Pi can prepare a queued follow-up in the same commit that ends
          // its predecessor. The reservation observes the actual turn even
          // when that first request checkpoint still has the previous pair.
          const pick = reservation.inference;
          if (pick) {
            const resolved = models.getModel(model.provider, pick.model);
            if (!choices || !resolved || !getSupportedThinkingLevels(resolved).includes(pick.effort))
              throw Error("Unsupported model selection");
            if (
              pick.model !== model.modelId &&
              !(await choices()).some(
                (item) => item.model === pick.model && item.efforts.includes(pick.effort),
              )
            )
              throw Error("Model unavailable for this account");
            m = resolved;
            options = { ...options, reasoning: pick.effort };
          }
          const instructions = [reservation.standing, policy?.instructions].filter(Boolean).join("\n\n");
          // Personal replies have no Weave ceiling. Preserve Pi's own options
          // (for example its summary size) without setting a response limit.
          const maxTokens =
            requests === null || tokens === null
              ? undefined
              : Math.min(
                  Math.floor((policy?.tokens ?? tokens) / (policy?.requests ?? requests)),
                  Math.floor(tokens / requests),
                  options?.maxTokens ?? Infinity,
                );
          if (options?.signal?.aborted) throw Error("Request aborted");
          if (scope && !scope.active()) throw Error("Application access revoked");
          // Keep parked tools in Pi's registry for recovery, but remove a
          // revoked grant from discovery before the next model request.
          const include = (tool: { name: string }) =>
            available(tool.name) && (!policy || policy.tools.includes(tool.name));
          // A model change applies to the entire replayed context. Keep the
          // journal intact so returning to a vision model restores previews.
          const omitImages = placement === "local" && !m.input.includes("image");
          const visible = {
            ...context,
            ...(instructions && context.messages[0]?.role !== "system"
              ? { systemPrompt: (context.systemPrompt ?? "") + "\n\n" + instructions }
              : {}),
            tools: context.tools?.filter(include),
            messages: context.messages.map((m, i) => {
              if (omitImages && (m.role === "user" || m.role === "toolResult") && Array.isArray(m.content))
                return {
                  ...m,
                  content: m.content.map((part) =>
                    part.type === "image"
                      ? { type: "text" as const, text: "[Image omitted for this text-only model]" }
                      : part,
                  ),
                };
              return m.role === "system"
                ? {
                    ...m,
                    ...(i === 0 && instructions
                      ? { sections: { ...m.sections, "weave.template": "\n\n" + instructions } }
                      : {}),
                    toolsAdded: m.toolsAdded?.filter(include),
                    toolsRemoved: m.toolsRemoved?.filter(include),
                  }
                : m;
            }),
          };
          const limit = brokered ? subscriptionLimits(maxTokens, retry) : undefined;
          const signals = [options?.signal, scope?.signal, limit?.signal].filter(
            (s): s is AbortSignal => !!s,
          );
          return stream(m, visible, {
            ...options,
            apiKey,
            ...(limit
              ? {
                  transport: "sse",
                  fetch: limit.fetch,
                  async onProviderStreamEvent(event, model) {
                    limit.observe(event);
                    await options?.onProviderStreamEvent?.(event, model);
                  },
                }
              : {}),
            ...(signals.length ? { signal: AbortSignal.any(signals) } : {}),
            ...(maxTokens === undefined ? {} : { maxTokens }),
            maxRetries: 0,
            async onPayload(body, model) {
              const payload = (await options?.onPayload?.(body, model)) ?? body;
              return paid ? { ...(payload as object), max_output_tokens: maxTokens } : payload;
            },
          });
        };
        const events = () => (pending ??= start());
        deferred[Symbol.asyncIterator] = async function* () {
          for await (const event of await events()) {
            if (scope && !scope.active()) throw Error("Application access revoked");
            yield event;
          }
        };
        deferred.result = async () => {
          const answer = await (await events()).result();
          if (scope && !scope.active()) throw Error("Application access revoked");
          if (retry && (answer.stopReason === "aborted" || answer.stopReason === "error"))
            answer.errorMessage = isContextOverflow(answer) ? failures.context : retry.error();
          return answer;
        };
        return deferred;
      };
      return models;
    },
  };
}

export const outputLimit = "Model output limit reached.";

// ChatGPT plan access rejects max_output_tokens. Limit the delivered stream
// as well as checking reported token usage before Pi accepts any tool call.
// The provider can count more tokens before cancellation reaches it.
function subscriptionLimits(max?: number, retry?: ReturnType<typeof interactive>) {
  const abort = new AbortController();
  const stop = (): never => {
    abort.abort();
    throw Error(outputLimit);
  };
  let requested = false;
  let bytes = 0;
  return {
    signal: retry ? abort.signal : AbortSignal.any([abort.signal, AbortSignal.timeout(240_000)]),
    fetch: (async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url !== "https://api.openai.com/v1/responses" || init?.method?.toUpperCase() !== "POST")
        throw Error("Unexpected subscription endpoint");
      const auth = new Headers(init.headers).get("authorization");
      if (!auth?.startsWith("Bearer ") || auth.startsWith("Bearer sk-")) throw Error("Subscription required");
      // One HTTP attempt for one reservation, including during verification.
      if (requested) throw Error("Subscription attempt already spent");
      requested = true;
      if (retry) return retry.request(input, { ...init, redirect: "manual" });
      const response = await fetch(input, { ...init, redirect: "manual" });
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        throw Error("Unexpected subscription redirect");
      }
      return response;
    }) as typeof fetch,
    observe(value: unknown) {
      if (max === undefined) return;
      const e = value as {
        type?: string;
        delta?: unknown;
        response?: { usage?: { output_tokens?: number } };
      };
      if (typeof e.delta === "string") {
        bytes += new TextEncoder().encode(e.delta).byteLength;
        if (bytes > max * 4) stop();
      }
      if (e.type === "response.completed" || e.type === "response.incomplete") {
        const output = e.response?.usage?.output_tokens;
        if (typeof output !== "number" || !Number.isSafeInteger(output) || output < 0 || output > max) stop();
      }
    },
  };
}
