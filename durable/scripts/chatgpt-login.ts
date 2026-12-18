import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { z } from "zod";

// Bind loopback first. Keep authorization URLs (including the state and
// the PKCE challenge), redirects and provider errors out of owner logs.
export async function signIn(
  post: (method: string, data: object) => Promise<Response>,
  offer: (local: string) => void,
) {
  const link = "/login/" + randomBytes(24).toString("base64url");
  const done = Promise.withResolvers<boolean>();
  let start: URL | undefined;
  let origin = "";
  let consumed = false;
  const server = createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Connection", "close");
    const error = () => res.writeHead(400).end("Invalid or expired Weave sign-in.");
    if (
      !start ||
      consumed ||
      req.method !== "GET" ||
      "http://" + req.headers.host !== origin ||
      !req.url?.startsWith("/") ||
      req.url.startsWith("//")
    )
      return error();
    if (req.url === link) return res.writeHead(302, { location: start.href }).end();
    let cb: URL;
    try {
      cb = new URL(req.url, origin);
    } catch {
      return error();
    }
    const q = cb.searchParams;
    if (
      cb.origin !== origin ||
      cb.pathname !== "/auth/callback" ||
      cb.hash ||
      ["code", "state", "iss", "client_id", "error"].some((k) => q.getAll(k).length > 1) ||
      (q.has("iss") && q.get("iss") !== "https://auth.openai.com") ||
      q.get("state") !== start.searchParams.get("state")
    )
      return error();
    if (!q.has("error") && !q.get("code")) return error();
    consumed = true;
    let ok = false;
    try {
      if (!q.has("error")) {
        const message = await post("model/complete", {
          code: q.get("code"),
          state: q.get("state"),
          ...(q.has("client_id") ? { clientId: q.get("client_id") } : {}),
        });
        const result = z
          .object({
            configured: z.boolean().optional(),
            phase: z
              .enum(["identity", "permission", "verification", "token", "keys", "callback", "revoked"])
              .optional(),
            status: z.int().optional(),
          })
          .parse(await message.json());
        ok = result.configured === true;
        if (result.phase)
          console.error(
            "Sign-in did not finish during " +
              result.phase +
              (result.status ? " (HTTP " + result.status + ")" : "") +
              ".",
          );
      }
    } catch {
      /* Never reflect authorization data. */
    }
    // Browsers may preconnect more than once. Flush the real callback
    // before closing any speculative sockets that never sent a request.
    if (res.destroyed) return done.resolve(ok);
    res.once("close", () => done.resolve(ok));
    res
      .writeHead(ok ? 200 : 400)
      .end(
        ok
          ? "Weave has your ChatGPT sign-in. You can close this window."
          : "Weave could not complete sign-in. Check the owner terminal.",
      );
  });
  const timeout = setTimeout(() => done.resolve(false), 10 * 60_000);
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    origin = "http://127.0.0.1:" + address.port;
    const body = z
      .strictObject({ url: z.string(), expires: z.int() })
      .parse(await (await post("model/begin", { port: address.port })).json());
    const url = new URL(body.url);
    if (
      url.origin !== "https://auth.openai.com" ||
      url.pathname !== "/api/accounts/authorize" ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.get("redirect_uri") !== origin + "/auth/callback" ||
      !/^[\w-]{43}$/.test(url.searchParams.get("state") ?? "") ||
      body.expires <= Date.now()
    )
      throw Error();
    start = url;
    offer(origin + link);
    return await done.promise;
  } finally {
    clearTimeout(timeout);
    server.close();
    server.closeAllConnections();
  }
}
