import {
  OAuthProvider,
  OAuthError,
  type OAuthHelpers,
  type OAuthResourceAuth,
} from "@cloudflare/workers-oauth-provider";
import type { ComputeGrant } from "../../protocol/thread/v2.ts";
import { callback, consent, scope } from "./consent.ts";
import { OAuthStore, week } from "./storage.ts";
import type { FileIdentity, Files } from "./files.ts";
import { serve, type Commands, type Execute, type Projects } from "./server.ts";
import type { Publisher, Publication } from "./worktree.ts";

type Bindings = { OAUTH_KV: OAuthStore; OAUTH_PROVIDER?: OAuthHelpers };
type Authority = {
  access(verifier: string, redeemFor?: string): Promise<ComputeGrant>;
  projects?: Projects;
  publish?(who: Publisher, input: Publication): Promise<Record<string, unknown>>;
  linkDirect?(who: Publisher, request: string, target: string): Promise<Record<string, unknown>>;
  status?(who: Publisher, request: string): Promise<Record<string, unknown>>;
  files?(identity: FileIdentity, input: Parameters<Files>[0]): ReturnType<Files>;
  command?(verifier: string, action: Parameters<Commands>[0]): ReturnType<Commands>;
  execute(verifier: string, action: Parameters<Execute>[0], project?: string): ReturnType<Execute>;
};
const resource = "/mcp";
const metadata = "/.well-known/oauth-protected-resource";
const endpoints = new Set([
  resource,
  metadata,
  metadata + resource,
  "/.well-known/oauth-authorization-server",
  "/authorize",
  "/oauth/token",
  "/oauth/register",
]);
export const mcpPath = (path: string) => endpoints.has(path);
const error = (status: number) => new Response(null, { status, headers: { "Cache-Control": "no-store" } });

// Bound both chunked and fixed-length bodies before serializing the
// authorization writes. A slow sender cannot block a paired decision.
async function bounded(request: Request, limit: number) {
  if (!request.body) return request;
  if (Number(request.headers.get("content-length")) > limit) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(limit);
  let offset = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (offset + value.byteLength > limit) {
      void reader.cancel();
      return null;
    }
    bytes.set(value, offset);
    offset += value.byteLength;
  }
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: bytes.subarray(0, offset),
  });
}

export class McpGate {
  readonly store: OAuthStore;
  private oauth: OAuthProvider<Bindings>;
  private origin: string;
  private changing: Promise<void> = Promise.resolve();
  private queued = 0;
  constructor(origin: string, store: OAuthStore, port: Authority) {
    this.origin = origin;
    this.store = store;
    const url = origin + resource;
    async function authenticate(props: unknown, subject: string | undefined, redeem = false) {
      const fingerprint = (props as { verifier?: unknown } | null)?.verifier;
      if (typeof fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(fingerprint)) throw Error();
      if (!subject) throw Error();
      const grant = await port.access(fingerprint, redeem ? subject : undefined);
      if (grant.id !== subject || grant.state !== "active") throw Error();
      return { grant, fingerprint };
    }
    this.oauth = new OAuthProvider<Bindings>({
      apiRoute: resource,
      apiHandler: {
        fetch: async (request, _env, ctx) => {
          const { auth } = ctx as ExecutionContext & { auth: OAuthResourceAuth };
          let caller;
          try {
            if (auth.audience !== url || !auth.scope.includes(scope)) throw Error();
            caller = await authenticate(ctx.props, auth.userId);
          } catch {
            return new Response(null, {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${origin + metadata + resource}"`,
              },
            });
          }
          if (request.method !== "POST")
            return new Response(null, { status: 405, headers: { Allow: "POST" } });
          // No secrets, client cookies or OAuth helpers enter a tool handler.
          const sanitized = new Headers(request.headers);
          sanitized.delete("authorization");
          sanitized.delete("cookie");
          const { grant, fingerprint } = caller;
          const { id, version, tree } = grant;
          return serve(
            new Request(request, { headers: sanitized }),
            grant,
            (action, project) => port.execute(fingerprint, action, project),
            port.files
              ? (input, project) => {
                  if (!!grant.personal !== !!project) throw Error();
                  return port.files!({ id, version, tree: project ?? tree }, input);
                }
              : undefined,
            port.projects,
            port.command ? (action) => port.command!(fingerprint, action) : undefined,
            port.publish
              ? {
                  origin,
                  authorize: (input) => port.publish!({ id, version }, input),
                  linkDirect: port.linkDirect
                    ? (request, target) => port.linkDirect!({ id, version }, request, target)
                    : undefined,
                  status: port.status ? (request) => port.status!({ id, version }, request) : undefined,
                }
              : undefined,
          );
        },
      },
      defaultHandler: {
        fetch: (request, env) =>
          new URL(request.url).pathname === "/authorize"
            ? consent(request, env.OAUTH_PROVIDER!, store)
            : error(404),
      },
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      allowTokenExchangeGrant: false,
      clientIdMetadataDocumentEnabled: false,
      allowPrivateUseRedirectUris: false,
      clientRegistrationTTL: week,
      accessTokenTTL: 900,
      // The provider requires explicit undefined for rotating refresh
      // credentials with no fixed end. Scoped clients keep the original TTL.
      refreshTokenTTL: undefined,
      scopesSupported: [scope, "offline_access"],
      requiredScopes: [scope],
      resourceMetadata: { resource: url, authorization_servers: [origin] },
      clientRegistrationCallback: ({ clientMetadata: m }) => {
        if (
          !Array.isArray(m.redirect_uris) ||
          m.redirect_uris.length < 1 ||
          m.redirect_uris.length > 8 ||
          !m.redirect_uris.every(callback)
        )
          return { code: "invalid_redirect_uri", description: "Use a native loopback callback." };
        if (
          m.client_name != null &&
          (typeof m.client_name !== "string" ||
            m.client_name.length > 120 ||
            /[\p{Cc}\p{Cf}]/u.test(m.client_name))
        )
          return { code: "invalid_client_metadata", description: "Invalid client name." };
      },
      tokenExchangeCallback: async ({ userId, props, clientId, grantType }) => {
        try {
          const { grant } = await authenticate(props, userId, grantType === "authorization_code");
          const left = Math.floor((grant.policy.expiresAt - Date.now()) / 1000);
          if (left < 1) throw Error();
          if (grant.personal && grantType === "authorization_code") store.retain(grant.id, clientId);
          return {
            accessTokenTTL: Math.min(900, left),
            ...(!grant.personal ? { refreshTokenTTL: week } : {}),
          };
        } catch {
          throw new OAuthError("invalid_grant", { description: "Connection unavailable." });
        }
      },
      onError() {}, // No grants, request bodies or client-controlled strings in logs.
    });
  }

  async handle(request: Request, ctx: DurableObjectState) {
    try {
      const u = new URL(request.url);
      const origin = request.headers.get("origin");
      if (
        u.origin !== this.origin ||
        !mcpPath(u.pathname) ||
        request.headers.has("upgrade") ||
        (u.search && !(u.pathname === "/authorize" && request.method === "GET"))
      )
        return error(404);
      if (origin !== null && origin !== this.origin) return error(403);
      if (!["GET", "HEAD", "POST"].includes(request.method)) return error(405);
      if (request.url.length > 8192) return error(414);
      const incoming = await bounded(request, u.pathname === resource ? 32768 : 8192);
      if (!incoming) return error(413);
      // The provider assigns auth and props. Give each dispatch its own
      // context, never the shared DurableObjectState or request bindings.
      const context = { waitUntil: ctx.waitUntil.bind(ctx), exports: ctx.exports } as ExecutionContext;
      const run = () => this.oauth.fetch(incoming, { OAUTH_KV: this.store }, context);
      let response: Response;
      if (u.pathname === resource || u.pathname.startsWith("/.well-known/")) response = await run();
      else {
        // Serialize consume/rotate operations, including replays racing
        // while the library awaits Web Crypto. Work never holds this lock.
        if (this.queued >= 16) return error(429);
        this.queued++;
        const pending = this.changing.then(run);
        this.changing = pending.then(
          () => {},
          () => {},
        );
        try {
          response = await pending;
        } finally {
          this.queued--;
        }
      }
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      // With no-referrer a WebKit form POST can have a null Origin.
      // Send only the origin on our own consent page, never OAuth parameters.
      headers.set(
        "Referrer-Policy",
        u.pathname === "/authorize" && response.status !== 303 ? "strict-origin" : "no-referrer",
      );
      headers.delete("Access-Control-Allow-Origin");
      return new Response(response.body, { status: response.status, headers });
    } catch {
      return error(400);
    }
  }
}
