import type { Identity } from "../receipts.ts";
import type { Api } from "./api.ts";

// A short-lived, non-TTY exec. No script in the URL, viewer, output journal
// or process handles. A lost exit can only lead to a new check.
export class InterruptedExchange extends Error {
  readonly sent: boolean;
  constructor(sent: boolean) {
    super("Environment preparation failed");
    this.sent = sent;
  }
}

export async function prepare(api: Api, machine: Identity, script: string, signal: AbortSignal) {
  const proof = Buffer.from("weave-ready\n");
  const data = await exchange(api, machine, script, signal, proof.length);
  if (!data.equals(proof)) throw Error("Environment preparation failed");
}

// Transfer data only through stdin and bounded stdout of a private helper.
// Nothing from a helper is forwarded into the user's Process stream.
export async function exchange(
  api: Api,
  machine: Identity,
  script: string,
  signal: AbortSignal,
  limit: number,
  task?: { control: "verify" | "TERM" | "KILL"; task: string },
) {
  signal.throwIfAborted();
  const socket = api.connect(machine, task ?? { bootstrap: true });
  return new Promise<Buffer>((resolve, reject) => {
    const parts: Buffer[] = [];
    let offset = 0;
    let started = false;
    let finished = false;
    const timer = setTimeout(fail, 120000);
    function finish(ok: boolean, interrupted = false) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      if (ok) resolve(Buffer.concat(parts));
      else if (interrupted) reject(new InterruptedExchange(started));
      else reject(Error("Environment preparation failed"));
      socket.terminate();
    }
    function fail() {
      finish(false);
    }
    signal.addEventListener("abort", fail, { once: true });
    const disconnected = () => finish(false, true);
    socket.once("error", disconnected);
    socket.once("close", disconnected);
    socket.on("unexpected-response", (_, response) => {
      finish(false, (response.statusCode ?? 0) >= 500);
      response.destroy();
    });
    socket.on("message", (data: Buffer, binary) => {
      if (finished) return;
      try {
        if (!started) {
          const info = binary ? null : JSON.parse(data.toString());
          if (
            info?.type !== "session_info" ||
            info.tty !== false ||
            typeof info.session_id !== "string" ||
            !/^[a-zA-Z0-9_-]+$/.test(info.session_id)
          )
            return fail();
          started = true;
          const body = Buffer.from(script);
          for (let sent = 0; sent < body.length; sent += 65536) {
            socket.send(Buffer.concat([Buffer.from([0]), body.subarray(sent, sent + 65536)]));
          }
          socket.send(Buffer.from([4]));
        } else if (binary && data[0] === 1 && data.length > 1 && offset + data.length - 1 <= limit) {
          parts.push(data.subarray(1));
          offset += data.length - 1;
        } else if (binary && data.length === 2 && data[0] === 3 && data[1] === 0) {
          finish(true);
        } else fail();
      } catch {
        fail();
      }
    });
  });
}
