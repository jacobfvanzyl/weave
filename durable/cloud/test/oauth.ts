// A native client with a local callback. No secrets or external account.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
export const callback = "http://127.0.0.1:45190/callback";
const random = () => randomBytes(32).toString("base64url");
const post = (url: string, params: Record<string, string>) =>
  fetch(url, { method: "POST", body: new URLSearchParams(params), redirect: "manual" });
export function register(origin: string, redirect = callback) {
  return fetch(origin + "/oauth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Synthetic <client>",
      redirect_uris: [redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
}
export async function authorization(origin: string) {
  const registration = await register(origin);
  assert.equal(registration.status, 201);
  const { client_id } = (await registration.json()) as { client_id: string };
  const verifier = random();
  const state = random();
  const resource = origin + "/mcp";
  const params = new URLSearchParams({
    client_id,
    response_type: "code",
    redirect_uri: callback,
    scope: "weave:compute offline_access",
    resource,
    state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
  });
  const url = origin + "/authorize?" + params.toString();
  const token = (code: string, override: Record<string, string> = {}) =>
    post(origin + "/oauth/token", {
      client_id,
      redirect_uri: callback,
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      resource,
      ...override,
    });
  const refresh = (value: string) =>
    post(origin + "/oauth/token", { grant_type: "refresh_token", refresh_token: value, client_id, resource });
  return { url, state, token, refresh };
}
