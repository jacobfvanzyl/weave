// Only this entry point speaks HTTP. Submissions, history and human answers
// stay on the private object stub, outside the Dispatcher's capability.
export default {
  fetch(request, env) {
    const url = new URL(request.url);
    if (
      !/^wt-[A-Za-z0-9_-]{22}$/.test(env.THREAD_ID) ||
      url.pathname !== `/v1/threads/${env.THREAD_ID}/operations` ||
      url.search ||
      request.method !== "GET"
    ) {
      return new Response(null, { status: 404 });
    }
    return env.THREADS.getByName(env.THREAD_ID).fetch(request);
  },
};

export function upgrade(ctx, env, request) {
  if (
    !/^[A-Za-z0-9_-]{43}$/.test(env.BRIDGE_SECRET) ||
    !env.THREAD_ID ||
    !ctx.id.equals(env.THREADS.idFromName(env.THREAD_ID))
  ) {
    return new Response(null, { status: 403 });
  }
  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response(null, { status: 426 });
  const [client, server] = Object.values(new WebSocketPair());
  const nonce = crypto.randomUUID();
  ctx.acceptWebSocket(server);
  server.serializeAttachment({ nonce });
  server.send(JSON.stringify({ type: "challenge", nonce }));
  return new Response(null, { status: 101, webSocket: client });
}

export async function authenticate(socket, env, challenge, request) {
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
    encoder.encode(env.BRIDGE_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify", "sign"],
  );
  const input = (role) =>
    encoder.encode(["weave-operation-v1", role, env.THREAD_ID, challenge, request.nonce].join("\n"));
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
  socket.serializeAttachment("ready");
  socket.send(JSON.stringify({ type: "authenticated", proof }));
}
