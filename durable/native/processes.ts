import type { ProcessPort } from "../processes/contract.ts";
import type { Operation, Receipt, Services } from "./types.ts";

// Only trusted runtime code supplies threadId. A tool call cannot select
// the owner port or supply the pinned launch approval itself.
export function processTools(port: ProcessPort, threadId: string): NonNullable<Services["processes"]> {
  const run =
    (start: boolean) =>
    async (operation: Operation, signal?: AbortSignal): Promise<Receipt> => {
      const send = (cancel: boolean) => port.agent(threadId, { kind: "execute", operation, start, cancel });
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
