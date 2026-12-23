// One private Weave installation. The browser only delivers a short-lived
// authorization code over loopback. The Worker owns PKCE, tokens and renewal.
import { Buffer } from "node:buffer";
import { createLocalJWKSet, jwtVerify, type JSONWebKeySet } from "jose";
import { z } from "zod";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const registration = "dynamic_agent_client";
const permission = "chatgpt.tokens.use.direct";
const requested = "openid profile email offline_access resource.invoke " + permission;
export const planModel = "gpt-6.3-astra";
const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const identifier = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/)
  .refine((s) => s !== registration);
export const start = z.strictObject({ port: z.int().min(1024).max(65535) });
export const callback = z.strictObject({
  state: z.string().regex(/^[\w-]{43}$/),
  code: z
    .string()
    .min(1)
    .max(8192)
    .regex(/^[!-~]+$/),
  clientId: identifier.optional(),
});
export type Identity = { clientId: string; subject: string };
export type Attempt = {
  state: string;
  nonce: string;
  verifier: string;
  redirect: string;
  expires: number;
};
export type Login = Identity & {
  access: string;
  refresh: string;
  idToken: string;
  expires: number;
  scopes: string[];
};
export async function challenge(host: string, port: number, previous?: Identity) {
  const attempt: Attempt = {
    state: random(),
    nonce: random(),
    verifier: random(),
    redirect: `http://127.0.0.1:${port}/auth/callback`,
    expires: Date.now() + 600_000,
  };
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(attempt.verifier));
  const url = new URL(issuer + "/api/accounts/authorize");
  url.search = new URLSearchParams({
    client_id: previous?.clientId ?? registration,
    ...(!previous ? { agent_name_hint: "Weave" } : {}),
    ext_agent_host_id: host,
    redirect_uri: attempt.redirect,
    response_type: "code",
    resource,
    scope: requested,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: "S256",
    code_challenge: Buffer.from(hash).toString("base64url"),
  }).toString();
  return { attempt, url: url.toString() };
}

export class GrantFailure extends Error {
  readonly phase: string;
  readonly status: number;
  constructor(phase: string, status = 0) {
    super("ChatGPT authorization unavailable");
    this.phase = phase;
    this.status = status;
  }
}

async function request(phase: string, url: string, options: RequestInit = {}) {
  const response = await fetch(url, { ...options, redirect: "manual", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) {
    await response.body?.cancel();
    throw new GrantFailure(phase, response.status);
  }
  return response;
}

const token = z.object({
  access_token: z
    .string()
    .min(1)
    .max(32768)
    .regex(/^\S+$/)
    .refine((s) => !s.startsWith("sk-")),
  refresh_token: z.string().min(1).max(32768),
  expires_in: z.int().positive().max(86400),
  id_token: z.string().min(1).max(32768).optional(),
  token_type: z.string().regex(/^bearer$/i),
  scope: z.string().optional(),
});

async function issue(fields: Record<string, string>, prior?: Login) {
  const raw = await request("token", issuer + "/api/accounts/oauth/token", {
    method: "POST",
    headers: { accept: "application/json" },
    body: new URLSearchParams({ ...fields, resource }),
  });
  const data = token.parse(await raw.json());
  const scopes = data.scope === undefined && prior ? prior.scopes : (data.scope ?? "").split(/\s+/);
  if (!scopes.includes(permission) || !scopes.includes("resource.invoke"))
    throw new GrantFailure("permission");
  return {
    access: data.access_token,
    refresh: data.refresh_token,
    expires: Date.now() + 1000 * data.expires_in,
    scopes,
    idToken: data.id_token ?? prior?.idToken,
  };
}

async function identity(idToken: string, clientId: string, nonce?: string) {
  const keys = await (await request("keys", issuer + "/.well-known/jwks.json")).json<JSONWebKeySet>();
  const { payload } = await jwtVerify(idToken, createLocalJWKSet(keys), {
    algorithms: ["RS256"],
    issuer,
    audience: clientId,
    requiredClaims: ["sub", "iat", "exp"],
    clockTolerance: 10,
  });
  if (
    !payload.sub ||
    typeof payload.sub !== "string" ||
    typeof payload.iat !== "number" ||
    payload.iat > Date.now() / 1000 + 10 ||
    (nonce !== undefined && payload.nonce !== nonce) ||
    (payload.azp !== undefined && payload.azp !== clientId) ||
    (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId)
  )
    throw new GrantFailure("identity");
  return { subject: payload.sub, clientId };
}

export async function exchange(
  a: Attempt,
  input: z.infer<typeof callback>,
  previous?: Identity,
): Promise<Login> {
  const clientId = input.clientId ?? previous?.clientId;
  if (
    !clientId ||
    (previous && previous.clientId !== clientId) ||
    Date.now() >= a.expires ||
    input.state !== a.state
  )
    throw new GrantFailure("callback");
  const session = await issue({
    grant_type: "authorization_code",
    client_id: clientId,
    code: input.code,
    code_verifier: a.verifier,
    redirect_uri: a.redirect,
  });
  if (!session.idToken) throw new GrantFailure("identity");
  const account = await identity(session.idToken, clientId, a.nonce);
  if (previous && previous.subject !== account.subject) throw new GrantFailure("identity");
  return { ...account, ...session, idToken: session.idToken };
}

export async function renew(previous: Login): Promise<Login> {
  const session = await issue(
    { grant_type: "refresh_token", client_id: previous.clientId, refresh_token: previous.refresh },
    previous,
  );
  if (!session.idToken || session.refresh === previous.refresh) throw new GrantFailure("refresh");
  if (
    session.idToken !== previous.idToken &&
    (await identity(session.idToken, previous.clientId)).subject !== previous.subject
  )
    throw new GrantFailure("identity");
  return { ...previous, ...session, idToken: session.idToken };
}

export async function planCatalog(access: string) {
  const r = await request("catalog", resource + "/models", {
    headers: { authorization: "Bearer " + access },
  });
  const result = await r.json<{ models?: unknown[] }>();
  if (!Array.isArray(result.models)) throw new GrantFailure("catalog");
  const entry = z.object({
    slug: z.string(),
    visibility: z.literal("list"),
    supported_reasoning_levels: z.array(z.union([z.string(), z.object({ effort: z.string() })])).nullish(),
  });
  return result.models.flatMap((raw) => {
    const parsed = entry.safeParse(raw);
    if (!parsed.success) return [];
    const { slug, supported_reasoning_levels } = parsed.data;
    return [
      { id: slug, levels: supported_reasoning_levels?.map((l) => (typeof l === "string" ? l : l.effort)) },
    ];
  });
}

export async function supportsModel(access: string) {
  return (await planCatalog(access)).some((m) => m.id === planModel);
}

export async function revoke(login: Login) {
  const r = await request("revocation", issuer + "/api/accounts/oauth/revoke", {
    method: "POST",
    body: new URLSearchParams({
      token: login.refresh,
      token_type_hint: "refresh_token",
      client_id: login.clientId,
    }),
  });
  return r.status === 200;
}
