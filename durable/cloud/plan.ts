import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { configure } from "../native/model.ts";
import type { Grant, Placement } from "../native/types.ts";
import { GrantFailure, planModel } from "./chatgpt.ts";

export type Access = { access: string; expires: number };
const deny = (): never => {
  throw new GrantFailure("unavailable");
};

// Pi's Sign in with ChatGPT transport uses the public Responses endpoint.
// Strip API key discovery and all sign-in/renewal capability from the
// Thread. Its store can only resolve a current access token from ModelGrant.
export function plan(
  resolve: () => Promise<Access | null>,
  blocked: () => Promise<boolean>,
  placement: Placement = "worker",
): Grant {
  const provider = openaiProvider();
  return {
    brokered: placement,
    blocked,
    provider: {
      ...provider,
      auth: {
        oauth: {
          ...provider.auth.oauth!,
          async login() {
            return deny();
          },
          async refresh() {
            return deny();
          },
          async toAuth(c) {
            if (!c.access || c.access.startsWith("sk-") || c.type !== "oauth") return deny();
            return { apiKey: c.access };
          },
        },
      },
    },
    subscription: {
      async list() {
        return [];
      },
      async read(id, options) {
        options?.signal?.throwIfAborted();
        if (id !== "openai") return deny();
        const value = await resolve();
        options?.signal?.throwIfAborted();
        if (!value) return deny();
        return { type: "oauth", access: value.access, expires: value.expires, refresh: "" };
      },
      async modify() {
        return deny();
      },
      async delete() {
        return deny();
      },
    },
    settings: {
      model: { provider: "openai", modelId: planModel },
      thinkingLevel: "medium",
      billing: "subscription",
      data: "send-to-provider",
      requests: 24,
      tokens: 98304,
    },
  };
}

// A single owner-authorized request, no prompt or tool from a client. Exercise
// the same Pi adapter and grant checks as a real turn. No reply is journalled.
export async function checkPlan(resolve: () => Promise<Access | null>, placement: Placement = "worker") {
  const grant = plan(resolve, async () => false, placement);
  const models = configure(grant, placement).install(async () => ({}));
  const model = models.getModel("openai", planModel);
  if (!model) throw new GrantFailure("model");
  let status = 0;
  const events = models.streamSimple(
    model,
    {
      messages: [{ role: "user", content: "Reply with only the exact text WEAVE_OK", timestamp: Date.now() }],
    },
    {
      signal: AbortSignal.timeout(45_000),
      reasoning: "medium",
      onResponse: (r) => {
        status = r.status;
      },
    },
  );
  for await (const _event of events) {
    /* drain Pi before reading its result */
  }
  const answer = await events.result();
  if (
    status !== 200 ||
    answer.stopReason !== "stop" ||
    answer.content.some((c) => c.type === "toolCall") ||
    answer.content
      .map((c) => (c.type === "text" ? c.text : ""))
      .join("")
      .trim() !== "WEAVE_OK"
  )
    throw new GrantFailure("response", status);
  return { input: answer.usage.input, output: answer.usage.output };
}
