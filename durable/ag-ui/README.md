# Weave AG-UI gateway and TypeScript client

The gateway connects to a local Dispatcher. Every HTTP request gets its own
native Thread connection. A lost stream drops this connection only. Pi keeps
the sole history, command receipts, running turn and pending decisions.

## Trusted single-Thread development

Run `npm ci --prefix durable` and `node durable/ag-ui/serve.ts /absolute/path/config.json`
on the Dispatcher machine (Node 24). The configuration is an owner-only regular
file (0600), containing `socket` (absolute path to dispatcher.sock), `threadId`,
`port` (0 for automatic) and `token` (32 random bytes encoded as unpadded
base64url). Generate this token separately. Never reuse a Dispatcher or model
secret. The server prints its loopback URL. Stopping the server removes access.

This mode gives the holder **owner decision rights for that Thread**. Keep it
private. Do not put the token in a browser bundle, URL, debug log or third-party
Application. There is no permissive CORS policy. The SDK accepts HTTPS and
loopback HTTP origins. A separate authorizer is required for untrusted clients.

A plain `@ag-ui/client` HttpAgent uses the printed POST URL, the Thread ID and
an `Authorization: Bearer <token>` header. The Weave client extends it.

```ts
import { weave } from "./sdk.ts";

const agent = weave({ origin, token }).thread(threadId);
await agent.connectAgent(); // read the committed transcript and current state
agent.addMessage({ id: crypto.randomUUID(), role: "user", content: text });
await agent.runAgent({ runId: crypto.randomUUID() });
const pending = agent.pendingInterrupts[0];
if (pending && pending.reason === "tool_call") {
  // Show the proposed operation and ask the owner for a decision first.
  const approved = await askOwner(pending);
  await agent.runAgent({ runId: crypto.randomUUID(),
    resume: [{ interruptId: pending.id, status: "resolved", payload: { approved } }] });
}
```

Keep the original message ID, run ID and exact payload until admission is
known. After an uncertain response, reconnect with a fresh agent, inspect
`agent.weave` and use `agent.follow(turnId)` for an ongoing turn. A new run
ID with a new user message is a new request. If a decision must be retried,
reuse the interrupt ID and the same payload. A new answer never wins over a
committed one. Question responses carry a string. An interrupt ends the HTTP
run, leaving the native turn pending.

| POST route | Behavior |
| --- | --- |
| `/v1/ag-ui` | AG-UI RunAgentInput and SSE. One new text message or one resume. |
| `/v1/ag-ui/history` | Finite passive view. No command, even with a local draft. |
| `/v1/ag-ui/follow` | Observe a known turn using `forwardedProps["weave:turn"]`. |
| `/v1/threads/command` | Native generation-bound queue, steer or cancel. Returns a keyed JSON receipt. |

Prepare an operation once with `agent.prepare({kind:"steer", text}, turnId)`,
then call `agent.send(command)`. Retry the same command to recover the receipt.
Queue uses a fresh turn ID. Steer and cancel address an existing one. Queue,
home and pending state are exposed by `agent.weave`. Process control, terminal
input, device management and credentials never flow through AG-UI. Request
bodies are JSON up to 1 MiB. A transport failure does not imply rejection.

See [the translation contract](../../docs/specs/wve-333-ag-ui.md) and the
stock client, two-device and restart test in [native-restart.ts](../worker/native-restart.ts).
