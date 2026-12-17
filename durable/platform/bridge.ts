import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { WebSocketServer, WebSocket } from "ws";
import type { View } from "../native/types.ts";
import type { Platform } from "./runtime.ts";

export type Link = { threadId: string; clientSecret: string; port: number };
const key = /^[A-Za-z0-9_-]{43}$/;

// The same mutually authenticated v2 directory and client routes as the
// Durable Object worker. Only the local Dispatcher knows the shared secret.
export async function serveNative(platform: Platform, link: Link) {
  if (!/^wt-[A-Za-z0-9_-]{22}$/.test(link.threadId) || !key.test(link.clientSecret))
    throw Error("Invalid private link");
  const server = new WebSocketServer({
    host: "127.0.0.1",
    port: link.port,
    maxPayload: 128 * 1024,
    perMessageDeflate: false,
  });
  server.on("connection", (socket, req) => {
    const route = /^\/v1\/threads\/(wt-[A-Za-z0-9_-]{22})\/(client|directory)$/.exec(req.url ?? "");
    if (!route || req.headers.origin) return socket.terminate();
    const [, id, channel] = route;
    const directory = channel === "directory";
    if (directory ? id !== link.threadId : !platform.owns(id)) return socket.terminate();
    const challenge = randomUUID();
    let authenticated = false,
      ended = false;
    const timer = setTimeout(() => socket.terminate(), 5000);
    function send(frame: unknown) {
      if (socket.readyState !== WebSocket.OPEN || socket.bufferedAmount > 4 * 1024 * 1024) {
        socket.terminate();
        return;
      }
      socket.send(JSON.stringify(frame));
    }
    const view: View & { close(): void } = {
      owner: true,
      send,
      close: () => socket.terminate(),
      attach(value) {
        this.attached = value && !ended;
        platform.subscribe(id, this as typeof view, this.attached);
      },
    };
    socket.once("close", () => {
      ended = true;
      clearTimeout(timer);
      view.attach(false);
    });
    socket.on("error", () => socket.terminate());
    send({ type: "challenge", nonce: challenge });
    let tail = Promise.resolve(),
      queued = 0;
    socket.on("message", (bytes, binary) => {
      if (binary || ++queued > 64) return socket.terminate();
      tail = tail
        .then(async () => {
          if (ended) return;
          const input = JSON.parse(bytes.toString());
          if (!authenticated) {
            if (
              input?.type !== "authenticate" ||
              typeof input.proof !== "string" ||
              !key.test(input.proof) ||
              typeof input.nonce !== "string" ||
              !key.test(input.nonce)
            )
              throw Error();
            const proof = (role: string) =>
              createHmac("sha256", link.clientSecret)
                .update(["weave-" + channel + "-v1", role, id, challenge, input.nonce].join("\n"))
                .digest("base64url");
            if (!timingSafeEqual(Buffer.from(input.proof), Buffer.from(proof("dispatcher")))) throw Error();
            authenticated = true;
            clearTimeout(timer);
            return send({ type: "authenticated", proof: proof("worker") });
          }
          if (directory) {
            if (input.kind === "owns" && typeof input.threadId === "string")
              return send({ type: "ownership", owns: platform.owns(input.threadId) });
            return send(await platform.request(input));
          }
          await platform.receive(id, input, view);
        })
        .catch(() => {
          ended = true;
          socket.terminate();
        })
        .finally(() => {
          queued--;
        });
    });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Missing native endpoint");
  return {
    config: {
      origin: "ws://127.0.0.1:" + address.port,
      threadId: link.threadId,
      clientSecret: link.clientSecret,
      directory: true,
      runtimeVersion: 2,
    },
    async close() {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
