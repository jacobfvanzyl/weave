// Boat v1, for an existing sandbox only. Never create, resume or delete a
// sandbox. A single POST creates work. All later reads use its two receipts.
import { z } from "zod";
import type { Description, Launch, Machine, Page, Remote } from "../contract/machine.ts";
import type { Output } from "../contract/index.ts";
import { script } from "../service.ts";

const count = z.int().nonnegative();
const processId = z.int().positive();
const historyId = z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/);
const offset = { stdoutOffset: count, stderrOffset: count };
const started = z.object({
  ok: z.literal(true),
  type: z.literal("command.started"),
  success: z.literal(true),
  processId,
  commandId: historyId.optional(),
});
const record = z.object({
  commandId: historyId,
  sandboxId: z.string(),
  processId: processId.nullish(),
  mode: z.literal("detached"),
  status: z.enum(["running", "exited", "failed", "timed_out", "lost", "killed"]),
  exitCode: count.nullish(),
  stdoutBytes: count,
  stderrBytes: count,
  outputTruncated: z.boolean().optional(),
});
const frame = z.discriminatedUnion("type", [
  z.object({ type: z.literal("attached"), processId, ...offset }),
  z.object({ type: z.literal("heartbeat") }),
  z.object({ type: z.literal("reconnect"), ...offset }),
  z.object({ type: z.enum(["stdout", "stderr"]), data: z.string(), nextOffset: count }),
  z.object({
    type: z.literal("exit"),
    status: z.enum(["lost", "exited", "running"]),
    exitCode: count.nullish(),
    signal: z.string().nullish(),
    ...offset,
  }),
  z.object({ type: z.literal("error") }),
]);
const log = z.object({
  ok: z.literal(true),
  type: z.literal("command.logs"),
  commandId: historyId,
  stream: z.enum(["stdout", "stderr"]),
  encoding: z.literal("base64"),
  data: z.base64(),
  offset: count,
  nextOffset: count,
  done: z.boolean(),
});
type Options = {
  id: string;
  sandbox: string;
  directory: string;
  token: () => string;
  available: () => boolean;
  runMicros: number;
  // The only endpoint override is a local test peer.
  loopbackPort?: number;
};
async function json(r: Response) {
  if (!r.ok || !r.body) {
    await r.body?.cancel();
    throw Error("Boat response unavailable");
  }
  const chunks: Buffer[] = [];
  let n = 0;
  const reader = r.body.getReader();
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      n += part.value.length;
      if (n > 2 * 1024 * 1024) throw Error("Oversized history");
      chunks.push(Buffer.from(part.value));
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    await reader.cancel().catch(() => {});
  }
}
export class BoatMachine implements Machine {
  readonly description: Description;
  readonly #options: Options;
  readonly #base: string;
  readonly #closed = new AbortController();
  constructor(options: Options) {
    const { id, sandbox, directory, loopbackPort, runMicros } = options;
    if (
      !/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/.test(sandbox) ||
      !directory.split("/").every((s) => /^[A-Za-z0-9_-][.A-Za-z0-9_-]*$/.test(s)) ||
      !Number.isSafeInteger(runMicros) ||
      runMicros <= 0
    )
      throw Error("Pin an existing Boat sandbox, private directory and cost ceiling");
    this.#options = { ...options };
    const origin =
      loopbackPort === undefined
        ? "https://boat.dev"
        : "http://127.0.0.1:" + z.int().min(1).max(65535).parse(loopbackPort);
    this.#base = origin + "/api/v1/sandboxes/" + sandbox;
    this.description = {
      id,
      identity: "boat/" + sandbox + "/" + directory,
      lifetime: "managed",
      wake: "never",
      price: { metered: "USD", runMicros, warmMinuteMicros: 0 },
      terminal: false,
      directories: false,
      maxRuntimeMs: 600000,
      capabilities: { os: "linux", arch: "unknown", tools: ["sh"] },
    };
  }
  online() {
    return !this.#closed.signal.aborted && this.#options.available();
  }
  async acquire() {
    if (!this.online()) throw Error("Boat unavailable");
  }
  async close() {
    this.#closed.abort();
  }
  async release() {}
  async #fetch(path: string, method = "GET", data?: object, ms = 15000) {
    const token = this.#options.token();
    if (!token) throw Error("No sandbox access");
    return fetch(this.#base + path, {
      method,
      redirect: "manual",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: data && JSON.stringify(data),
      signal: AbortSignal.any([this.#closed.signal, AbortSignal.timeout(ms)]),
    });
  }
  async start(launch: Launch) {
    if (launch.pty || launch.directory) throw Error("Unsupported Boat mode");
    const timeoutSeconds = Math.min(600, Math.ceil(((launch.deadline ?? 0) - Date.now()) / 1000));
    if (timeoutSeconds < 1) throw Error("Missing runtime limit");
    const body = { command: script(launch), cwd: this.#options.directory, detached: true, timeoutSeconds };
    const r = started.parse(await json(await this.#fetch("/commands", "POST", body, 70000)));
    return { process: String(r.processId), history: r.commandId, stdout: 0, stderr: 0 };
  }
  #check(r: Remote, data: z.infer<typeof record>) {
    if (
      data.sandboxId !== this.#options.sandbox ||
      data.commandId !== r.history ||
      String(data.processId) !== r.process
    )
      throw Error("Mismatched command receipt");
    return data;
  }
  async #history(remote: Remote): Promise<Page> {
    const next = { ...remote };
    const lost = { next, output: [], gap: true, lost: true };
    if (!remote.history) return lost;
    const path = "/command-history/" + historyId.parse(remote.history);
    const raw = await this.#fetch(path);
    if (raw.status === 404 || raw.status === 410) {
      await raw.body?.cancel();
      return lost;
    }
    const data = this.#check(
      remote,
      z
        .object({ ok: z.literal(true), type: z.literal("command.info"), command: record })
        .parse(await json(raw)).command,
    );
    if (["lost", "failed"].includes(data.status)) return lost;
    const output: Output[] = [];
    let gap = !!data.outputTruncated;
    for (const stream of ["stdout", "stderr"] as const) {
      if (data[stream === "stdout" ? "stdoutBytes" : "stderrBytes"] <= next[stream]) continue;
      const r = await this.#fetch(
        path + "/logs?encoding=base64&limit=65536&stream=" + stream + "&offset=" + next[stream],
      );
      if (r.status === 404 || r.status === 410) {
        await r.body?.cancel();
        gap = true;
        continue;
      }
      const part = log.parse(await json(r));
      const bytes = Buffer.from(part.data, "base64");
      if (
        part.commandId !== remote.history ||
        part.stream !== stream ||
        part.offset < next[stream] ||
        part.offset + bytes.length !== part.nextOffset
      )
        throw Error("Inconsistent history");
      gap ||= part.offset !== next[stream];
      output.push({ stream, bytes });
      next[stream] = part.nextOffset;
      if (!part.done && bytes.length) return { next, output, gap };
      if (!part.done && data.status !== "running") gap = true;
    }
    if (data.status === "running") return { next, output, gap };
    if (data.status === "killed" || data.status === "timed_out")
      return { next, output, gap, exit: { kind: "cancelled" } };
    if (data.status === "exited" && data.exitCode != null)
      return { next, output, gap, exit: { kind: "exited", code: data.exitCode } };
    return { ...lost, output };
  }
  async read(remote: Remote): Promise<Page> {
    const id = processId.parse(Number(remote.process));
    const suffix = "?stdoutOffset=" + remote.stdout + "&stderrOffset=" + remote.stderr;
    const r = await this.#fetch("/commands/" + id + "/stream" + suffix, "GET", undefined, 1600);
    if (!r.ok || !r.body) {
      await r.body?.cancel();
      if ([404, 409, 410].includes(r.status)) return this.#history(remote);
      throw Error("Boat stream unavailable");
    }
    const reader = r.body.getReader();
    const next = { ...remote };
    const output: Output[] = [];
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    let line = "",
      attached = false,
      bytes = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        line += decoder.decode(part.value, { stream: true });
        if (line.length > 2 * 1024 * 1024) throw Error("Oversized stream");
        let i;
        while ((i = line.indexOf("\n")) >= 0) {
          const chunk = line.slice(0, i);
          line = line.slice(i + 1);
          if (!chunk.trim()) continue;
          const f = frame.parse(JSON.parse(chunk));
          if (f.type === "attached") {
            if (attached || f.processId !== id) throw Error("Wrong process");
            if (f.stdoutOffset !== next.stdout || f.stderrOffset !== next.stderr)
              return this.#history(remote);
            attached = true;
          } else if (!attached || f.type === "error") return this.#history(remote);
          else if (f.type === "stdout" || f.type === "stderr") {
            const b = Buffer.from(f.data);
            if (next[f.type] + b.length !== f.nextOffset) return this.#history(remote);
            next[f.type] = f.nextOffset;
            bytes += b.length;
            output.push({ stream: f.type, bytes: b });
            if (bytes >= 65536) return { next, output };
          } else if (f.type === "exit" || f.type === "reconnect") {
            if (f.stdoutOffset !== next.stdout || f.stderrOffset !== next.stderr)
              return this.#history(remote);
            if (f.type === "reconnect") return { next, output };
            if (f.status === "exited" && f.exitCode != null)
              return { next, output, exit: { kind: "exited", code: f.exitCode } };
            if (f.status === "exited" && f.signal) return { next, output, exit: { kind: "cancelled" } };
            return this.#history(remote);
          }
        }
        if (output.length) return { next, output };
      }
    } catch (e) {
      if (e instanceof Error && e.name === "TimeoutError") return { next, output };
      throw e;
    } finally {
      await reader.cancel().catch(() => {});
    }
    return { next, output };
  }
  async stop(remote: Remote) {
    const id = processId.parse(Number(remote.process));
    const reply = z
      .object({
        type: z.literal("command.stopped"),
        ok: z.literal(true),
        processId,
        running: z.literal(false),
        command: record.nullable(),
      })
      .parse(await json(await this.#fetch("/commands/" + id, "DELETE")));
    if (reply.processId !== id) throw Error("Wrong command");
    if (reply.command && remote.history) this.#check(remote, reply.command);
    // Confirmation of the final status and any remaining logs comes
    // through read(), including after a lost stop response.
  }
}
