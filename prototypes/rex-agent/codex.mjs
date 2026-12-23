import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { realpathSync } from "node:fs";
import { check } from "./wire.mjs";

export const capabilities = {
  harness: "Codex App Server",
  isolatedDynamicTools: true,
  sandbox: "read-only",
  stream: true,
  approvals: "Weave fixture tools only",
  interrupt: true,
  followUp: "while provider session lives",
  resume: false,
  steering: false,
};

export function startCodex({ home, cwd, tools, notify, lost }) {
  const proc = spawn("codex", ["app-server", "--stdio", "--log-dir", home + "/logs"], {
    cwd,
    stdio: ["pipe", "pipe", "ignore"],
    env: { HOME: process.env.HOME, PATH: process.env.PATH, USER: process.env.USER, LANG: "en_US.UTF-8" },
  });
  let seq = 0,
    closed = false,
    threadId;
  const waiting = new Map();
  function close() {
    if (closed) return;
    closed = true;
    proc.kill();
    for (const reject of waiting.values()) reject.fail();
    waiting.clear();
    lost();
  }
  proc.on("error", close);
  proc.on("exit", close);
  proc.stdin.on("error", close);
  const write = (packet) => proc.stdin.write(JSON.stringify(packet) + "\n");
  function call(method, params) {
    return new Promise((resolve, reject) => {
      check(!closed, "provider disconnected");
      const id = ++seq;
      const timer = setTimeout(close, 30000);
      waiting.set(id, {
        ok: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        fail: () => {
          clearTimeout(timer);
          reject(Error("Codex rejected " + method));
        },
      });
      write({ id, method, params });
    });
  }
  createInterface({ input: proc.stdout }).on("line", (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      return close();
    }
    const { id, method, params, result, error } = event;
    if (!method) {
      const pending = waiting.get(id);
      waiting.delete(id);
      if (error) pending?.fail();
      else pending?.ok(result);
    } else if (id !== undefined) {
      if (method !== "item/tool/call" || !threadId || params.threadId !== threadId) {
        write({ id, error: { code: -32601, message: "Unsupported request" } });
        return;
      }
      notify(method, params, (success, text) => {
        if (!closed) write({ id, result: { success, contentItems: [{ type: "inputText", text }] } });
      });
    } else if (threadId && params?.threadId === threadId) notify(method, params);
  });
  return {
    close,
    async open() {
      await call("initialize", {
        clientInfo: { name: "weave_rex", version: "0.1" },
        capabilities: { experimentalApi: true },
      });
      write({ method: "initialized" });
      const r = await call("thread/start", {
        cwd,
        ephemeral: true,
        sandbox: "read-only",
        approvalPolicy: "never",
        environments: [],
        isolatedDynamicTools: true,
        baseInstructions: "You assist with a disposable two-machine fixture. Use only supplied tools.",
        developerInstructions:
          "Follow the user. Never invent tool results. Report refusals without retrying.",
        dynamicTools: Object.entries(tools).map(([name, description]) => ({
          type: "function",
          name,
          description,
          inputSchema: { type: "object", properties: {}, additionalProperties: false },
        })),
      });
      check(
        r.isolatedDynamicTools &&
          r.sandbox.type === "readOnly" &&
          r.approvalPolicy === "never" &&
          realpathSync(r.cwd) === cwd,
        "isolation or checkout mismatch",
      );
      threadId = r.thread.id;
      return { threadId, model: r.model, cwd: r.cwd, pid: proc.pid };
    },
    async turn(text) {
      const r = await call("turn/start", {
        threadId,
        effort: "low",
        input: [{ type: "text", text, text_elements: [] }],
      });
      return r.turn.id;
    },
    interrupt: (turnId) => call("turn/interrupt", { threadId, turnId }),
  };
}
