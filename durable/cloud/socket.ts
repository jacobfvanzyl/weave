import { EventEmitter } from "node:events";
import type { Connector } from "../../compute/engine/sprites/api.ts";

// Keep the Sprites session, frame parser, reconnect offsets and deadline
// enforcement common to Node and workerd. The Workers runtime handles pings.
export const connect: Connector = (address, options) => {
  const controller = new AbortController();
  let webSocket: WebSocket | undefined;
  let closed = false;
  const socket = Object.assign(new EventEmitter(), {
    readyState: 0,
    send(data: Buffer | string) {
      if (!webSocket || closed) throw Error("Computer disconnected");
      webSocket.send(data);
    },
    terminate: end,
  });
  function end() {
    if (closed) return;
    closed = true;
    clearTimeout(timeout);
    controller.abort();
    try {
      webSocket?.close(1000, "complete");
    } catch {}
    socket.readyState = 3;
    socket.emit("close");
  }
  const timeout = setTimeout(end, options.handshakeTimeout);
  async function upgrade() {
    const response = await fetch(address.replace(/^ws/, "http"), {
      headers: { ...options.headers, Upgrade: "websocket" },
      redirect: "manual",
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (closed) {
      const abandoned = response.webSocket;
      if (abandoned) {
        abandoned.accept();
        abandoned.close(1000);
      } else await response.body?.cancel();
      return;
    }
    if (response.status !== 101 || !response.webSocket) {
      await response.body?.cancel();
      socket.emit("unexpected-response", null, { statusCode: response.status, destroy() {} });
      end();
      return;
    }
    webSocket = response.webSocket;
    webSocket.binaryType = "arraybuffer";
    webSocket.addEventListener("message", ({ data }) => {
      if (closed) return;
      const bytes = typeof data === "string" ? Buffer.from(data) : Buffer.from(data);
      if (bytes.length > options.maxPayload) return end();
      socket.emit("message", bytes, typeof data !== "string");
    });
    webSocket.addEventListener("error", end);
    webSocket.addEventListener("close", end);
    socket.readyState = 1;
    webSocket.accept();
  }
  void upgrade().catch(end);
  return socket;
};
