export type Env = {
  THREADS: DurableObjectNamespace;
  THREAD_ID: string;
  CLIENT_SECRET: string;
  PLACEMENTS?: string;
};
function channel(url: URL, env: Env) {
  if (url.pathname === `/v1/threads/${env.THREAD_ID}/client` && env.CLIENT_SECRET) return "client";
}
// Only provisioned names may instantiate an object. Select the same
// credentials again by object identity on every cold start or hibernation.
export function forObject(ctx: DurableObjectState, env: Env): Env {
  if (!env.PLACEMENTS) return env;
  const grant = JSON.parse(env.PLACEMENTS).find((g: Env) =>
    ctx.id.equals(env.THREADS.idFromName(g.THREAD_ID)),
  );
  if (!grant) throw new Error("Unprovisioned Thread");
  return { ...grant, THREADS: env.THREADS };
}

export default {
  fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    const grant = env.PLACEMENTS ? JSON.parse(env.PLACEMENTS).find((g: Env) => channel(url, g)) : env;
    if (
      !/^wt-[A-Za-z0-9_-]{22}$/.test(grant?.THREAD_ID) ||
      !channel(url, grant) ||
      url.search ||
      request.method !== "GET"
    ) {
      return new Response(null, { status: 404 });
    }
    return env.THREADS.getByName(grant.THREAD_ID).fetch(request);
  },
};

export function upgrade(ctx: DurableObjectState, env: Env, request: Request, directory = false) {
  const route = directory ? "directory" : channel(new URL(request.url), env);
  if (
    !route ||
    !/^[A-Za-z0-9_-]{43}$/.test(env.CLIENT_SECRET) ||
    !env.THREAD_ID ||
    (!directory && !ctx.id.equals(env.THREADS.idFromName(env.THREAD_ID)))
  ) {
    return new Response(null, { status: 403 });
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response(null, { status: 426 });
  const [client, server] = Object.values(new WebSocketPair());
  const nonce = crypto.randomUUID();
  ctx.acceptWebSocket(server);
  server.serializeAttachment({ nonce, route });
  server.send(JSON.stringify({ type: "challenge", nonce }));
  return new Response(null, { status: 101, webSocket: client });
}

export async function authenticate(
  socket: WebSocket,
  env: Env,
  { nonce: challenge, route }: { nonce: string; route: string },
  request: { type: string; nonce: string; proof: string },
) {
  if (route !== "directory" && route !== "client") return socket.close(1008, "Invalid route");
  const domain = route === "directory" ? "weave-directory-v1" : "weave-client-v1";
  // Consume the challenge before yielding, including on an invalid attempt.
  socket.serializeAttachment("checking");
  if (
    request?.type !== "authenticate" ||
    !/^[A-Za-z0-9_-]{43}$/.test(request.nonce) ||
    !/^[A-Za-z0-9_-]{43}$/.test(request.proof)
  ) {
    return socket.close(1008, "Authentication required");
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(env.CLIENT_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify", "sign"],
  );
  const input = (role: string) =>
    encoder.encode([domain, role, env.THREAD_ID, challenge, request.nonce].join("\n"));
  const bytes = Uint8Array.from(atob(request.proof.replaceAll("-", "+").replaceAll("_", "/")), (c) =>
    c.charCodeAt(0),
  );
  if (!(await crypto.subtle.verify("HMAC", key, bytes, input("dispatcher")))) {
    return socket.close(1008, "Authentication failed");
  }
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, input("worker")));
  const proof = btoa(String.fromCharCode(...mac))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
  socket.serializeAttachment(
    route === "directory" ? { directory: true } : { client: true },
  );
  socket.send(JSON.stringify({ type: "authenticated", proof }));
}
