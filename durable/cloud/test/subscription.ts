import { zstdDecompressSync } from "node:zlib";
import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { SignJWT } from "jose";
import type { Pilot } from "./runtime.ts";
import { Response, type DevConfig, type MiniflareWorkerConfig } from "miniflare";

type Declaration = { type: string; name: string };
type Payload = {
  model: string;
  reasoning?: { effort: string };
  max_output_tokens?: number;
  tools?: Declaration[];
  input: { type?: string; tools?: Declaration[] }[];
  instructions?: string;
};
export type Reply = string | { name: string; arguments: string; call_id: string };

export function events(reply: Reply, output = 8) {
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
    usage: { input_tokens: 8, output_tokens: output, total_tokens: output + 8 },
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

const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
const clientId = "weave-test-issued-client";
export const check = { confirm: "one-subscription-request" };
export const passed = { state: "passed", input: 8, output: 8 };
export function simulatedAccount() {
  const token = (v: number) => "synthetic.access-" + v;
  const scope = "offline_access openid profile email resource.invoke chatgpt.tokens.use.direct";
  const usage = {
    refresh: 0,
    signIn: 0,
    checks: 0,
    revoked: 0,
    lists: 0,
    catalog: [] as { slug: string; visibility: string; supported_reasoning_levels?: { effort: string }[] }[],
    reportedOutput: 8,
    requests: [] as Payload[],
    rejected: [] as string[],
    reply: (_payload: Payload): Reply => "From the pilot",
    gate: Promise.resolve(),
    renew: Promise.resolve(),
    probed: "WEAVE_OK",
    fault: "",
    subject: "synthetic-account",

    firstExpiry: 30,
  };
  let url: URL;
  const configure = (config: MiniflareWorkerConfig, dev: DevConfig) => {
    config.compatibilityFlags = ["nodejs_compat"];
    config.exports!.ModelGrant = { type: "durable-object", storage: "sqlite" };
    config.env!.CHATGPT_INFERENCE = { type: "text", value: "verified" };
    config.env!.MODEL = { type: "durable-object", worker: config.name, exportName: "ModelGrant" };
    config.env!.MODEL_SEAL = { type: "text", value: randomBytes(32).toString("base64url") };
    config.env!.OPENAI_API_KEY = { type: "text", value: "sk-must-never-be-used" };
    dev.outboundService = {
      type: "fetcher",
      async handler(req) {
        const target = new URL(req.url);
        const b = Buffer.from(await req.arrayBuffer());
        const text = (req.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(b) : b).toString();
        const form = new URLSearchParams(text);
        const broken = (name: string) => usage.fault === name;
        if (target.origin === "https://auth.openai.com") {
          if (target.pathname === "/.well-known/jwks.json" && req.method === "GET")
            return Response.json({
              keys: broken("key")
                ? []
                : [{ ...keys.publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" }],
            });
          if (
            target.pathname === "/api/accounts/oauth/revoke" &&
            req.method === "POST" &&
            form.get("token")?.startsWith("synthetic-refresh-")
          ) {
            usage.revoked++;
            return new Response(null, { status: broken("revoke") ? 503 : 200 });
          }
          if (
            target.pathname === "/api/accounts/oauth/token" &&
            req.method === "POST" &&
            form.get("client_id") === clientId &&
            form.get("resource") === "https://api.openai.com/v1"
          ) {
            const refresh = form.get("grant_type") === "refresh_token";
            if (refresh) {
              assert.equal(form.get("refresh_token"), "synthetic-refresh-" + usage.refresh);
              usage.refresh++;
              await usage.renew;
            } else {
              assert.equal(form.get("grant_type"), "authorization_code");
              assert.equal(form.get("redirect_uri"), url.searchParams.get("redirect_uri"));
              assert.equal(form.get("code"), "test-auth-code");
              assert.equal(
                createHash("sha256").update(form.get("code_verifier")!).digest("base64url"),
                url.searchParams.get("code_challenge"),
              );
              usage.signIn++;
              await usage.gate;
            }
            if (broken("exchange")) return new Response("sensitive token error", { status: 403 });
            const id = await new SignJWT({ nonce: broken("nonce") ? "other" : url.searchParams.get("nonce") })
              .setIssuer(broken("issuer") ? "https://example.invalid" : "https://auth.openai.com")
              .setAudience(broken("audience") ? "another" : clientId)
              .setSubject(usage.subject)
              .setIssuedAt()
              .setExpirationTime(broken("expiry") ? "-30s" : "1h")
              .setProtectedHeader({ alg: "RS256", kid: "test" })
              .sign(keys.privateKey);
            return Response.json({
              id_token: id,
              token_type: "Bearer",
              scope: broken("scope") ? "openid resource.invoke" : scope,
              access_token: broken("api") ? "sk-never" : token(usage.refresh),
              refresh_token: "synthetic-refresh-" + usage.refresh,
              expires_in: refresh ? 3600 : usage.firstExpiry,
            });
          }
        }
        if (
          target.origin === "https://api.openai.com" &&
          req.headers.get("authorization") === "Bearer " + token(usage.refresh) &&
          !text.includes("synthetic-refresh")
        ) {
          if (target.pathname === "/v1/models" && req.method === "GET") {
            usage.lists++;
            if (broken("catalog")) return Response.json({ detail: "private detail" }, { status: 403 });
            return Response.json({
              models: [
                { slug: "gpt-6.3-astra", visibility: broken("model") ? "hidden" : "list" },
                ...usage.catalog,
              ],
            });
          }
          if (target.pathname === "/v1/responses" && req.method === "POST") {
            const input = JSON.parse(text);
            assert.equal(input.max_output_tokens, undefined);
            assert.ok(input.store === false && input.stream === true);
            assert.ok(
              input.model === "gpt-6.3-astra" ||
                usage.catalog.some((m) => m.slug === input.model && m.visibility === "list"),
            );
            assert.equal(req.headers.get("chatgpt-account-id"), null);
            if (text.includes("Reply with only the exact text WEAVE_OK")) {
              usage.checks++;
              assert.equal(input.tools?.length ?? 0, 0);
              if (broken("response")) return new Response("sensitive upstream error", { status: 403 });
              if (broken("redirect")) return Response.redirect("https://example.invalid/", 307);
              if (broken("retry")) return new Response("temporary", { status: 503 });
              return events(usage.probed, broken("too-many") ? 4097 : 8);
            }
            usage.requests.push(input);
            return events(usage.reply(input), usage.reportedOutput);
          }
        }
        usage.rejected.push(target.origin + target.pathname);
        return new Response(null, { status: 403 });
      },
    };
  };
  function capture(next: string) {
    url = new URL(next);
    assert.equal(url.origin + url.pathname, "https://auth.openai.com/api/accounts/authorize");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
    assert.equal(
      url.searchParams.get("scope"),
      scope.replace("offline_access openid profile email", "openid profile email offline_access"),
    );
    assert.match(url.searchParams.get("ext_agent_host_id")!, /^urn:uuid:/);
    return { code: "test-auth-code", state: url.searchParams.get("state")!, clientId };
  }
  async function begin(p: Pilot) {
    const login = await p.operator<{ url: string }>("model/begin", { port: 1455 });
    return { input: capture(login.url), url };
  }
  async function login(p: Pilot, verify = true) {
    const { input } = await begin(p);
    assert.deepEqual(await p.operator("model/complete", input), { configured: true });
    if (verify) assert.deepEqual(await p.operator("model/check", check), passed);
  }
  return { configure, usage, begin, login, capture };
}
