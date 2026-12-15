import type { Binding, Config, Control, Params, Peer, Response } from "./legacy.ts";
import { createInterface } from "node:readline";
import { session } from "./storage.ts";
import { run } from "./loop.ts";

const capability = "weave/turnCheckpointV1";
const send = (message: object) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

export function serve(config: Config) {
  process.umask(0o077);
  let current: Binding | undefined,
    server: { serverId: string } | undefined,
    turn: Control | undefined,
    sequence = 0;
  const replies = new Map<string, PromiseWithResolvers<Response>>();
  function request(method: string, params: object) {
    const id = "agent-" + ++sequence;
    const reply = Promise.withResolvers<Response>();
    replies.set(id, reply);
    send({ id, method, params });
    return reply.promise;
  }

  const peer: Peer = {
    update(key, update) {
      send({
        method: "session/update",
        params: { sessionId: current!.id, update, _meta: { [capability]: key } },
      });
    },
    ask(task, message) {
      return request("elicitation/create", {
        mode: "form",
        sessionId: current!.id,
        message,
        _meta: { [capability]: { question: String(task) } },
        requestedSchema: {
          type: "object",
          properties: { answer: { type: "string", title: "Answer" } },
          required: ["answer"],
        },
      });
    },
    async mcp(method, args = {}) {
      if (!server) {
        if (method === "tools/list") return { tools: [] };
        throw Error("The Host MCP server is unavailable");
      }
      const response = await request("mcp/message", {
        serverId: server.serverId,
        requestId: "weave-" + (sequence + 1),
        method,
        params: { ...args, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } },
      });
      if (response.error) throw Error(response.error.message);
      return response.result;
    },
  };

  async function dispatch(method: string, params: Params) {
    if (method === "initialize") {
      if (!params.clientCapabilities?._meta?.[capability])
        throw Error("This agent needs a checkpoint-capable Weave Host");
      return {
        protocolVersion: 1,
        agentInfo: { name: "weave-durable", version: "1" },
        agentCapabilities: { sessionCapabilities: { resume: {}, close: {} }, mcpCapabilities: { acp: true } },
        _meta: { steering: { supported: true }, [capability]: true },
      };
    }
    if (method === "session/new" || method === "session/resume") {
      if (turn) throw Error("A turn is already running");
      const fresh = method === "session/new";
      if (!fresh && !params.sessionId) throw Error("Missing ACP session ID");
      current = session(params.cwd, config.model, fresh ? undefined : params.sessionId);
      server = params.mcpServers?.find((s) => s.type === "acp" && s.name === "weave");
      return fresh ? { sessionId: current!.id } : {};
    }
    if (!current || params.sessionId !== current!.id) throw Error("Unknown ACP session");
    const key = params._meta?.[capability];
    switch (method) {
      case "session/prompt": {
        if (!key?.turnId || turn) throw Error("Missing or overlapping Weave turn");
        turn = { ready: Promise.withResolvers<void>() };
        try {
          turn.result = run(current, config, peer, { ...key, prompt: params.prompt }, turn);
          return await turn.result;
        } finally {
          turn.ready.resolve();
          turn = undefined;
          for (const reply of replies.values()) reply.reject(Error("Turn ended"));
          replies.clear();
        }
      }
      case "_session/steering": {
        const running = turn;
        if (!running || !Number.isSafeInteger(key?.steer)) return { outcome: "promptRequired" };
        await running.ready.promise;
        if (running !== turn || running.cancelled || !running.steer) return { outcome: "promptRequired" };
        return running.steer(params.prompt, key!.steer);
      }
      case "session/cancel":
      case "session/close":
        if (turn) {
          const running = turn;
          running.cancelled = true;
          await running.cancel?.();
          await running.result?.catch(() => {});
        }
        return {};
      default:
        throw Error("Unsupported ACP method");
    }
  }

  const lines = createInterface({ input: process.stdin });
  lines.on("line", (line) => {
    const { id, method, params, result, error } = JSON.parse(line);
    if (!method) {
      const reply = replies.get(id);
      replies.delete(id);
      if (error) reply?.reject(Error(error.message));
      else reply?.resolve(result);
      return;
    }
    // Requests such as elicitation need this reader while session/prompt is open.
    dispatch(method, params).then(
      (result) => {
        if (id !== undefined) send({ id, result });
      },
      (cause) => {
        if (id !== undefined) send({ id, error: { code: -32603, message: cause.message } });
      },
    );
  });
  // Losing the Host is suspension. Do not abort the Pi submission or send a
  // synthetic answer to a parked task.
  lines.on("close", () => process.exit(0));
}
