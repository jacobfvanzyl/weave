import type { HttpAgentConfig } from "@ag-ui/client";

export type ClientCredentials = { instance: string; secret: string };
export type ClientState = { selected: string | null; shared: Record<string, Record<string, unknown>> };
export type Delivery = { kind: "execute"; call: string; name: string; args: Record<string, unknown> };
export type Claim = Delivery | { kind: "idle" } | { kind: "reconcile"; call: string };
export type ClientResult =
  { state: "succeeded"; value: Record<string, unknown> } | { state: "failed" | "unknown" };
export type ReceiptStore = {
  // Per call, atomically persist the first claim *before* invoking a handler.
  begin(call: string): Promise<boolean>;
  load(call: string): Promise<ClientResult | undefined>;
  save(call: string, receipt: ClientResult): Promise<void>;
};

export type Connection = { origin: string; token: string; fetch?: HttpAgentConfig["fetch"] };
export function connection(options: Connection) {
  const { origin, token } = options;
  const url = new URL(origin);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)))
  )
    throw Error("Use HTTPS or a loopback origin");
  if (!token) throw Error("Missing access token");
  const request: NonNullable<HttpAgentConfig["fetch"]> = (target, init) =>
    (options.fetch ?? fetch)(target, { ...init, redirect: "error" });
  async function post<T>(body: object): Promise<T> {
    const r = await request(url.origin + "/v1/clients", {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!r.ok) throw Error("Client operation rejected (" + r.status + ")");
    return (await r.json()) as T;
  }
  return { url, request, post };
}

// This connection needs only one instance secret. A viewer with the
// Application token cannot post results for a previously chosen instance.
export function clientInstance(options: Connection) {
  const { post } = connection(options);
  const poll = () => post<Claim>({ kind: "poll" });
  const report = async (call: string, receipt: ClientResult) => {
    const result = await post<{ ack: string }>({ kind: "result", call, receipt });
    if (result.ack !== call) throw Error("Missing Client receipt");
  };
  let busy = false;
  let pending: { call: string; receipt: ClientResult } | undefined;
  return {
    poll,
    report,
    offline: () => post<{ offline: true }>({ kind: "offline" }),
    async step(receipts: ReceiptStore, handle: (delivery: Delivery) => Promise<ClientResult>) {
      if (busy) throw Error("Only one reader per Client instance");
      busy = true;
      try {
        if (!pending) {
          const claim = await poll();
          if (claim.kind === "idle") return false;
          const { call } = claim;
          let receipt = await receipts.load(call);
          if (!receipt && claim.kind === "execute" && (await receipts.begin(call))) {
            try {
              receipt = await handle(claim);
            } catch {
              receipt = { state: "unknown" };
            }
            await receipts.save(call, receipt);
          }
          pending = { call, receipt: receipt ?? { state: "unknown" } };
        }
        await report(pending.call, pending.receipt);
        pending = undefined;
        return true;
      } finally {
        busy = false;
      }
    },
  };
}
