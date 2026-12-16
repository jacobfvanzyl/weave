import type { Identity } from "../receipts.ts";
import type { Api } from "./api.ts";

// A short-lived, non-TTY exec. No script in the URL, viewer, output journal,
// retry loop or process handles. A lost exit can only lead to a new *check*.
export async function prepare(api: Api, machine: Identity, script: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = api.connect(machine, { bootstrap: true });
  await new Promise<void>((resolve, reject) => {
    const proof = Buffer.from("weave-ready\n");
    let offset = 0;
    let started = false;
    let finished = false;
    const timer = setTimeout(fail, 120000);
    function finish(ok: boolean) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", fail);
      if (ok) resolve();
      else reject(Error("Environment preparation failed"));
      socket.terminate();
    }
    function fail() {
      finish(false);
    }
    signal.addEventListener("abort", fail, { once: true });
    socket.once("error", fail);
    socket.once("close", fail);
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
          socket.send(Buffer.concat([Buffer.from([0]), Buffer.from(script)]));
          socket.send(Buffer.from([4]));
        } else if (
          binary &&
          data[0] === 1 &&
          data.subarray(1).equals(proof.subarray(offset, offset + data.length - 1))
        ) {
          offset += data.length - 1;
        } else if (binary && data.length === 2 && data[0] === 3 && data[1] === 0 && offset === proof.length) {
          finish(true);
        } else fail();
      } catch {
        fail();
      }
    });
  });
}
