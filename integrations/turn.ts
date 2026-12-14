// Observe one local turn using the same read-only interface as any CLI client.
// The sink receives only these signals. It cannot attach, approve or cancel.
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type Turn = { thread: string; turn: string };
export type Progress = "started" | "tools" | "waiting" | "complete" | "cancelled" | "stopped" | "failed";
export type Sink = (step: Progress) => Promise<void>;

export function localHost() {
  const state = process.env.XDG_STATE_HOME || join(homedir(), ".local/state");
  return resolve(process.env.WEAVE_DAEMON_DIR || join(state, "weave/daemon"));
}

export async function observe(target: Turn, send: Sink) {
  const { thread, turn } = target;
  const observer = Bun.spawn(["weave", "threads", "follow", thread, "--turn", turn, "--json"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  try {
    const lines = createInterface({ input: Readable.from(observer.stdout) });
    return await follow(target, lines, observer.exited, send);
  } finally {
    if (observer.exitCode === null) observer.kill();
  }
}

export async function follow(
  selection: Turn,
  lines: AsyncIterable<string>,
  exited: Promise<number>,
  send: Sink,
) {
  const { thread, turn } = selection;
  let started = false,
    tools = false,
    last = 0;
  for await (const line of lines) {
    const { threadId, seq, event } = JSON.parse(line);
    if (threadId !== thread || !Number.isSafeInteger(seq) || seq <= 0) throw Error();
    if (seq <= last) continue;
    last = seq;
    if (event.kind === "turnStarted") {
      if (started || event.threadId !== thread || event.turnId !== turn) throw Error();
      started = true;
      await send("started");
    }
    const notification = event.notification;
    if (
      started &&
      !tools &&
      event.kind === "update" &&
      notification?.sessionId === thread &&
      notification.update?.sessionUpdate === "tool_call"
    ) {
      tools = true;
      await send("tools");
    }
  }
  // The follower resolves interruptions, cancellation and waiting. A disconnected
  // observer says nothing about the outcome, even after a turnEnded event.
  const code = await exited;
  const outcomes: Partial<Record<number, Progress>> = {
    0: "complete",
    4: "failed",
    5: "cancelled",
    6: "stopped",
    7: "waiting",
  };
  const result = outcomes[code];
  if (!started || !result) throw Error();
  await send(result);
  return code;
}
