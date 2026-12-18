import { zstdDecompressSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { Response, type DevConfig, type MiniflareWorkerConfig } from "miniflare";

type Payload = { model: string; max_output_tokens?: number; input: unknown[]; instructions?: string };
export type Reply = string | { name: string; arguments: string; call_id: string };

export function events(reply: Reply) {
  const id = "id_" + randomBytes(6).toString("hex");
  const message =
    typeof reply === "string"
      ? {
          type: "message",
          role: "assistant",
          id,
          status: "completed",
          content: [{ type: "output_text", text: reply, annotations: [] }],
        }
      : { type: "function_call", id, status: "completed", ...reply };
  const response = {
    id,
    output: [message],
    status: "completed",
    usage: { input_tokens: 8, output_tokens: 8, total_tokens: 16 },
  };
  const blocks = [
    { type: "response.created", response: { id, status: "in_progress", output: [] } },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...message, status: "in_progress", content: [] },
    },
    ...(typeof reply === "string"
      ? [{ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: id, delta: reply }]
      : [
          {
            type: "response.function_call_arguments.done",
            output_index: 0,
            item_id: id,
            arguments: reply.arguments,
          },
        ]),
    { type: "response.output_item.done", output_index: 0, item: message },
    { type: "response.completed", response },
  ];
  return new Response(blocks.map((event) => "data: " + JSON.stringify(event) + "\n\n").join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

export function simulatedAccount() {
  const account = "synthetic-account";
  const token = (v: number) =>
    "synthetic." +
    Buffer.from(
      JSON.stringify({
        "https://api.openai.com/auth": { chatgpt_account_id: account },
        v,
      }),
    ).toString("base64url") +
    ".signature";
  const usage = {
    refresh: 0,
    signIn: 0,
    requests: [] as Payload[],
    rejected: [] as string[],
    reply: (_payload: Payload): Reply => "From the pilot",
    gate: Promise.resolve(),
    renew: Promise.resolve(),
  };
  const configure = (config: MiniflareWorkerConfig, dev: DevConfig) => {
    config.compatibilityFlags = ["nodejs_compat"];
    config.exports!.ModelGrant = { type: "durable-object", storage: "sqlite" };
    config.env!.CHATGPT_INFERENCE = { type: "text", value: "enabled" };
    config.env!.MODEL = { type: "durable-object", worker: config.name, exportName: "ModelGrant" };
    config.env!.MODEL_SEAL = { type: "text", value: randomBytes(32).toString("base64url") };
    dev.outboundService = {
      type: "fetcher",
      async handler(req) {
        const target = new URL(req.url);
        const bytes = Buffer.from(await req.arrayBuffer());
        const body = (
          req.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes
        ).toString();
        if (target.origin === "https://auth.openai.com" && req.method === "POST") {
          if (target.pathname === "/api/accounts/deviceauth/usercode") {
            usage.signIn++;
            return Response.json({ device_auth_id: "attempt", user_code: "TEST-1234", interval: 0 });
          }
          if (target.pathname === "/api/accounts/deviceauth/token" && body.includes("TEST-1234")) {
            await usage.gate;
            return Response.json({ authorization_code: "approved", code_verifier: "verifier" });
          }
          if (target.pathname === "/oauth/token") {
            if (body.includes("refresh_token") && body.includes("synthetic-refresh-0")) {
              usage.refresh++;
              await usage.renew;
              return Response.json({
                access_token: token(1),
                refresh_token: "synthetic-refresh-1",
                expires_in: 3600,
              });
            }
            if (body.includes("approved") && body.includes("verifier"))
              return Response.json({
                access_token: token(0),
                refresh_token: "synthetic-refresh-0",
                expires_in: 30,
              });
          }
        }
        if (
          target.href === "https://chatgpt.com/backend-api/codex/responses" &&
          req.method === "POST" &&
          req.headers.get("authorization") === "Bearer " + token(1) &&
          req.headers.get("chatgpt-account-id") === account &&
          !body.includes("synthetic-refresh")
        ) {
          const input = JSON.parse(body);
          usage.requests.push(input);
          return events(usage.reply(input));
        }
        usage.rejected.push(target.origin + target.pathname);
        return new Response(null, { status: 403 });
      },
    };
  };
  return { configure, usage };
}
