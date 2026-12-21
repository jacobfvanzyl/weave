import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Socket } from "../../../compute/engine/sprites/api.ts";
import { stream } from "../../../compute/engine/sprites/stream.ts";

const info = Buffer.from(JSON.stringify({ type: "session_info", session_id: "test-1", tty: false }));
function peer(react: (emit: (b: Buffer) => void) => void, exit = 0) {
  const emitter = new EventEmitter();
  let ended = false;
  const emit = (b: Buffer) => emitter.emit("message", b, true);
  const socket = Object.assign(emitter, {
    readyState: 1,
    terminate: () => {
      ended = true;
    },
    send(b: Buffer) {
      if (b[0] === 4) emit(Buffer.from([3, exit]));
      else if (b[1] === 0) react(emit);
    },
  }) as Socket;
  queueMicrotask(() => emitter.emit("message", info, false));
  return { socket, closed: () => ended };
}

test("progress can be fragmented or coalesced with the final frame, but never completes the request", async () => {
  const { socket, closed } = peer((emit) => {
    const frame = Buffer.alloc(8 + 8 + 8 + 4 + 1);
    frame.writeUInt32BE(4, 16);
    frame.writeUInt32BE(1, 20);
    frame.write("true", 24);
    frame[28] = 42;
    for (const piece of [
      frame.subarray(0, 2),
      frame.subarray(2, 17),
      frame.subarray(17, 24),
      frame.subarray(24),
    ]) {
      emit(Buffer.concat([Buffer.from([1]), piece]));
    }
  });
  const reply = await stream(socket, "program", new AbortController().signal, (talk) =>
    talk({ kind: "open" }),
  );
  assert.deepEqual(reply, { value: true, body: Buffer.from([42]) });
  assert.ok(closed());
});

test("unconfirmed exits, stderr, oversized frames, extra output and cancellation leave no successful receipt", async () => {
  const frame = Buffer.from([1, 0, 0, 0, 4, 0, 0, 0, 0, 116, 114, 117, 101]);
  for (const mode of ["exit", "stderr", "size", "extra", "abort"]) {
    const abort = new AbortController();
    const { socket, closed } = peer(
      (emit) => {
        if (mode === "abort") return abort.abort();
        if (mode === "stderr") return emit(Buffer.from([2, 65]));
        if (mode === "size") return emit(Buffer.from([1, 12, 0, 0, 1, 0, 0, 0, 0]));
        emit(frame);
        if (mode === "extra") emit(frame);
      },
      mode === "exit" ? 8 : 0,
    );
    await assert.rejects(stream(socket, "program", abort.signal, (talk) => talk({ kind: "open" })));
    assert.ok(closed());
  }
});
