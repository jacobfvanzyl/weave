import type { Frame } from "../../protocol/thread/v2.ts";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { once } from "node:events";

export type Channel = {
  send(frame: Frame): void;
  next(): Promise<Frame>;
  close(): void;
};
export type Open = (thread: string, signal: AbortSignal) => Promise<Channel>;

// Use the Dispatcher's authenticated local socket. The browser never sees the
// worker key or a generic JSON-RPC tunnel. Each viewer owns one connection.
export function dispatcher(path: string): Open {
  return async (thread, signal) => {
    if (!/^wt-[a-zA-Z0-9_-]+$/.test(thread)) throw Error("Invalid Thread");
    signal.throwIfAborted();
    const socket = connect({ path, signal });
    const lines = createInterface({ input: socket, crlfDelay: Infinity });
    const iterator = lines[Symbol.asyncIterator]();
    const close = () => {
      lines.close();
      socket.destroy();
    };
    socket.on("error", close);
    lines.on("error", close);
    async function receive() {
      const { value, done } = await iterator.next();
      if (done || value.length > 1024 * 1024) throw Error("Thread disconnected");
      return JSON.parse(value);
    }
    function send(value: object) {
      signal.throwIfAborted();
      if (socket.destroyed) throw Error("Thread disconnected");
      socket.write(JSON.stringify(value) + "\n");
    }
    async function rpc(id: number, method: string, params: object) {
      send({ jsonrpc: "2.0", id, method, params });
      const reply = await receive();
      if (reply.id !== id || !reply.result) throw Error("Dispatcher unavailable");
    }
    try {
      await once(socket, "connect", { signal });
      await rpc(1, "dispatcher/hello", { protocol: 2, client: { name: "weave-ag-ui", version: "1" } });
      await rpc(2, "hosts/open", { host: "runtime:durable:" + thread });
      return { next: receive, send, close };
    } catch (e) {
      close();
      throw e;
    }
  };
}
