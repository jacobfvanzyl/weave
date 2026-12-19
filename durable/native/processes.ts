import type { ProcessAction, ProcessResult } from "../../protocol/thread/v2.ts";
import type { Operation, Receipt, Resolve, Services } from "./types.ts";

// Private native transport. Never forward an entire journal entry.
export type Preview = {
  summary: string;
  approval: string;
  id?: string;
  tree?: string;
  revision?: number;
  confirm: boolean;
  offered?: string[];
};
export type AgentRequest =
  | { kind: "preview"; request: Resolve & { offered?: string[] } }
  | {
      kind: "execute";
      operation: Pick<Operation, "name" | "key" | "args" | "service" | "answer"> & {
        target: Pick<Operation["target"], "process">;
      };
      start: boolean;
      cancel: boolean;
    };
export interface ProcessPort {
  person(action: ProcessAction): Promise<ProcessResult>;
  agent(threadId: string, request: AgentRequest): Promise<Preview | Receipt>;
}
export type Envelope =
  { role: "person"; action: ProcessAction } | { role: "agent"; threadId: string; request: AgentRequest };

// Only trusted runtime code supplies threadId. A tool call cannot select
// the owner port or supply the pinned launch approval itself.
export function processTools(port: ProcessPort, threadId: string): NonNullable<Services["processes"]> {
  const run =
    (start: boolean) =>
    async (operation: Operation, signal?: AbortSignal): Promise<Receipt> => {
      const {
        name,
        key,
        args,
        service,
        answer,
        target: { process },
      } = operation;
      const send = (cancel: boolean) =>
        port.agent(threadId, {
          kind: "execute",
          operation: { name, key, args, service, answer, target: { process } },
          start,
          cancel,
        });
      const abort = () => void send(true).catch(() => {});
      signal?.addEventListener("abort", abort, { once: true });
      try {
        const reply = await send(!!signal?.aborted);
        return "state" in reply ? reply : { state: "unknown" };
      } catch {
        // A lost launch response is safe to look up by ID. A keystroke
        // cannot be replayed when delivery is ambiguous.
        return { state: operation.name === "weave_api" || !start ? "unknown" : "retry" };
      } finally {
        signal?.removeEventListener("abort", abort);
      }
    };
  return {
    caller: threadId,
    resolve: () => null,
    async preview({ name, args, key, target }) {
      const { home = null, revision: minimumRevision, ...context } = target;
      const value = await port.agent(threadId, {
        kind: "preview",
        request: { ...context, key, home, name, args, minimumRevision },
      });
      if (!("approval" in value)) throw Error("Process unavailable");
      return value;
    },
    describe: (op) => op.target.process!.summary,
    authorized: (op) => !!op.target.process,
    start: run(true),
    reconcile: run(false),
  };
}
