import type { OAuthHelpers, ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { OAuthStore, linkCode, requestId } from "./storage.ts";

export const scope = "weave:compute";

// Native public clients use a loopback receiver. No remotely supplied
// metadata, logos, redirect chains or client URLs are ever fetched.
export function callback(value: unknown) {
  if (typeof value !== "string" || value.length > 1024) return false;
  try {
    const u = new URL(value);
    return (
      u.protocol === "http:" &&
      !!u.port &&
      !u.username &&
      !u.password &&
      !u.hash &&
      ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) &&
      !/[\\\s]/u.test(value)
    );
  } catch {
    return false;
  }
}

const escape = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function page(headers: Headers, body: string, status = 200) {
  headers.set("Content-Type", "text/html; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  headers.set(
    "Content-Security-Policy",
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'",
  );
  headers.set("X-Frame-Options", "DENY");
  headers.set("X-Content-Type-Options", "nosniff");
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Weave</title>
<style>
:root {color-scheme:light dark; font:16px/1.5 system-ui; --accent:light-dark(#59439c,#c7b4ff)}
main {max-width:35rem;margin:8vh auto;padding:1rem;overflow-wrap:anywhere}
header {color:var(--accent);font-weight:650;letter-spacing:.04em}
h1 {font-size:1.75rem;line-height:1.2} h2 {font-size:1rem}
code {font-size:.94em} .request {display:block;padding:1rem;background:color-mix(in srgb,currentColor 8%,transparent);border-radius:10px;user-select:all}
button {font:inherit;cursor:pointer;border:0;padding:.6rem 1rem;border-radius:.6rem}
button[value=approve] {color:Canvas;background:var(--accent);font-weight:600}
form {display:flex;gap:.75rem;margin-top:1.75rem} small {display:block}
</style></head><body><main><header>Weave · Compute</header>${body}</main></body></html>`,
    { status, headers },
  );
}
function form(handle: string) {
  return `<form method="post" action="/authorize"><input type="hidden" name="handle" value="${escape(handle)}">
<button type="submit" name="decision" value="deny">Deny</button>
<button type="submit" name="decision" value="approve">Connect</button></form>`;
}
function prompt(detail: ConsentDescription, handle: string) {
  return `<h1>Connect a client to Weave</h1>
<p><bdi><strong>${escape(detail.clientName)}</strong></bdi> requests access to Compute (<code>${scope}</code>).
Sessions sharing this connection will share the permissions and limits you choose.</p>
<p>Continue only if you started this sign-in. The client supplied its name.
The browser will return to <strong>${escape(detail.redirectHost)}</strong> on this computer.</p>
<small><code>${escape(detail.redirectUri)}</code></small>
<h2>Link on your Mac or iPad</h2>
<p>Open Weave, go to Home → Linked clients and enter this code.</p>
<code class="request" style="font-size:1.5rem;letter-spacing:.08em">${linkCode(handle)}</code>
<p>A personal link lets every session of this client edit all current and future Projects and run commands on all Computers until you unlink it. Personal Computers run commands as your OS account, even outside a Project.</p>
<details><summary>Limit access to one Project instead</summary>
<p>On your paired Mac, use <code>weave compute grants issue</code> with <code>--connect</code> and the request ID below. Choose the Project and permissions there.</p>
<code class="request">${requestId(handle)}</code></details>
<p>After confirming in Weave, choose Connect. This request expires in ten minutes.</p>${form(handle)}`;
}

export async function consent(request: Request, oauth: OAuthHelpers, store: OAuthStore) {
  try {
    if (request.method === "GET") {
      const query = new URL(request.url).searchParams;
      if ([...query.keys()].some((k) => query.getAll(k).length !== 1)) throw Error();
      const auth = await oauth.parseAuthRequest(request);
      if (
        !callback(auth.redirectUri) ||
        auth.codeChallengeMethod !== "S256" ||
        !auth.codeChallenge ||
        !/^[A-Za-z0-9_-]{43}$/.test(auth.codeChallenge) ||
        !auth.state ||
        auth.state.length > 2048 ||
        auth.scope.some((s) => s !== scope && s !== "offline_access")
      )
        throw Error();
      const detail = await oauth.describeConsent(auth);
      const { handle, headers } = await oauth.beginConsent(auth);
      store.pending(handle, detail.clientName.trim() || "Unnamed client", new URL(detail.redirectUri).origin);
      return page(headers, prompt(detail, handle));
    }
    if (
      request.method !== "POST" ||
      request.headers.get("origin") !== new URL(request.url).origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded"
    )
      throw Error();
    const formData = new URLSearchParams(await request.clone().text());
    const handle = formData.get("handle");
    if (
      !handle ||
      handle.length > 1024 ||
      formData.getAll("handle").length !== 1 ||
      formData.getAll("decision").length !== 1
    )
      throw Error();
    const decision = formData.get("decision");
    if (decision === "deny") {
      const refused = await oauth.denyConsent(request, handle);
      store.finish(handle);
      return new Response(null, { status: 303, headers: refused.headers });
    }
    if (decision !== "approve") throw Error();
    const match = store.find(requestId(handle));
    if (!match) throw Error();
    if (!match.grant)
      return page(
        new Headers(),
        `<h1>Waiting for Weave</h1>
<p>Confirm the link in Home → Linked clients on your paired Mac or iPad. Then choose Connect.</p>
<code class="request">${linkCode(handle)}</code>
<details><summary>Scoped request ID</summary><code class="request">${requestId(handle)}</code></details>${form(handle)}`,
        409,
      );
    const approved = await oauth.approveConsent(request, handle);
    store.finish(handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: match.grant,
      metadata: {},
      scope: [scope, ...(approved.request.scope.includes("offline_access") ? ["offline_access"] : [])],
      props: { verifier: match.verifier },
      revokeExistingGrants: false,
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 303, headers: approved.headers });
  } catch {
    return page(
      new Headers(),
      "<h1>Unable to connect</h1><p>Check the client and start a fresh sign-in. Never share a pairing key with an external client.</p>",
      400,
    );
  }
}
