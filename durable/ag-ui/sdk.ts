export { PairedAgent } from "./paired.ts";
import { HttpAgent } from "@ag-ui/client";
import { connection, type ClientState, type ClientCredentials, type Connection } from "./clients.ts";
export {
  clientInstance,
  type ClientResult,
  type ReceiptStore,
  type Delivery,
  type ClientState,
  type ClientCredentials,
} from "./clients.ts";
import type { RunAgentInput } from "@ag-ui/core";
import type { Control, Receipt } from "./control.ts";
import type { Transcript } from "./transcript.ts";

type Snapshot = Transcript["snapshot"]["weave"];

// The normal AG-UI surface stays usable by a stock HttpAgent. The additional
// methods address native control operations separately from run input.
export class WeaveAgent extends HttpAgent {
  get weave(): Snapshot | undefined {
    return this.state?.weave;
  }

  protected override connect(input: RunAgentInput) {
    const follow = typeof input.forwardedProps?.["weave:turn"] === "string";
    const reader = new HttpAgent({
      threadId: this.threadId,
      url: this.url + (follow ? "/follow" : "/history"),
      headers: this.headers,
      fetch: this.fetch,
    });
    this.abortController = reader.abortController;
    // History requests carry no prompt, draft or answer, even if this client
    // still holds optimistic messages from a failed HTTP request.
    return reader.run({
      threadId: this.threadId,
      runId: input.runId,
      messages: [],
      tools: [],
      context: [],
      forwardedProps: input.forwardedProps,
    });
  }

  follow(turnId: string) {
    return this.connectAgent({ forwardedProps: { "weave:turn": turnId } });
  }

  prepare(action: Control["action"], turnId: string, key: string = crypto.randomUUID()): Control {
    const generation = this.weave?.head.generation;
    if (!generation) throw Error("Connect before issuing Thread commands");
    return { threadId: this.threadId, turnId, key, generation, action };
  }

  // Retain the prepared command until receipt. A stale generation never
  // silently becomes a new command, even after reconnecting.
  async send(command: Control): Promise<Receipt> {
    if (command.threadId !== this.threadId) throw Error("Wrong Thread");
    const url = new URL("/v1/threads/command", this.url);
    const response = await this.fetch(url.href, {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json" },
      body: JSON.stringify(command),
      redirect: "error",
    });
    if (!response.ok) throw Error("Missing Thread receipt (" + response.status + ")");
    const result = (await response.json()) as Receipt;
    if (result.key !== command.key || (result.kind !== "accepted" && result.kind !== "rejected"))
      throw Error("Unexpected Thread receipt");
    return result;
  }
}

export function weave(options: Connection) {
  const { token } = options;
  const { url, request, post } = connection(options);
  return {
    registerClient(threadId: string, label: string, tools: string[]) {
      return post<ClientCredentials>({ kind: "register", threadId, label, tools });
    },
    selectClient(threadId: string, instance: string) {
      return post<{ selected: string }>({ kind: "select", threadId, instance });
    },
    clientState(threadId: string) {
      return post<ClientState>({ kind: "state", threadId });
    },
    async create(binding: string, key: string = crypto.randomUUID()) {
      const response = await request(url.origin + "/v1/threads", {
        method: "POST",
        headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
        body: JSON.stringify({ binding, key }),
      });
      if (!response.ok) throw Error("Thread creation failed (" + response.status + ")");
      const data = (await response.json()) as { threadId: string; key: string };
      if (data.key !== key || !/^wt-[A-Za-z0-9_-]{22}$/.test(data.threadId))
        throw Error("Unexpected Thread receipt");
      return data;
    },
    thread(threadId: string) {
      return new WeaveAgent({
        threadId,
        url: url.origin + "/v1/ag-ui",
        headers: { Authorization: "Bearer " + token },
        fetch: request,
      });
    },
  };
}
