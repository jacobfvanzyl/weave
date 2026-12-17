// A small embedded review Application. Only this backend receives the
// Application bearer. Send each UI its own instance secret privately.
import { weave, clientInstance, type Delivery, type ClientResult, type ReceiptStore } from "../ag-ui/sdk.ts";

export const names = ["client_context", "client_navigate"];
export async function review(origin: string, token: string, key: string) {
  const app = weave({ origin, token });
  const { threadId } = await app.create("review", key);
  return {
    threadId,
    agent: app.thread(threadId),
    register: (label: string) => app.registerClient(threadId, label, names),
    select: (instance: string) => app.selectClient(threadId, instance),
    state: () => app.clientState(threadId),
    async start(runId: string, messageId: string) {
      const a = app.thread(threadId);
      a.addMessage({
        role: "user",
        id: messageId,
        content: "Review the selected code and take me to the issue.",
      });
      await a.runAgent({ runId });
      return a;
    },
  };
}

export function viewer(
  origin: string,
  secret: string,
  receipts: ReceiptStore,
  ui: {
    selectedPath(): string;
    showLine(path: string, line: number): Promise<void>;
  },
  request?: typeof fetch,
) {
  const client = clientInstance({ origin, token: secret, fetch: request });
  async function handle({ name, args }: Delivery): Promise<ClientResult> {
    const selected = ui.selectedPath();
    // The model can only request navigation in the already selected file.
    // Never open a supplied URL, arbitrary file path or execute script.
    if (name === "client_context" && selected) return { state: "succeeded", value: { path: selected } };
    if (
      name === "client_navigate" &&
      selected &&
      args.path === selected &&
      typeof args.line === "number" &&
      Number.isSafeInteger(args.line) &&
      args.line >= 1 &&
      args.line <= 100000
    ) {
      await ui.showLine(selected, args.line);
      return { state: "succeeded", value: { path: selected, line: args.line } };
    }
    return { state: "failed" };
  }
  return { step: () => client.step(receipts, handle), offline: client.offline };
}
