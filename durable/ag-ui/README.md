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

## Embedded Application interface (v1)

An [Application backend](../platform/README.md) can use the public TypeScript
[SDK](sdk.ts) and an owner-issued bearer. Put the bearer in the backend's
secret store. TLS is required off loopback. The SDK refuses redirects.
Every read, registration, claim and result checks the original Binding.

[The review example](../examples/review.ts) uses only the SDK. Start with
a Template containing `weave_read`, `client_context` and `client_navigate`
and the [review declarations](../examples/review-tools.ts) in the Binding.
Give it the `read`, `submit`, `create` and `client` actions, access to one
Working Tree and a budget. No Compute Profile or MCP connection is needed.
Run this example against a real local Dispatcher with synthetic files and
a deterministic model from the repository root.

```sh
cargo build -p weave-cli
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" node --test durable/test/clients.test.ts
```

1. The backend calls `review(origin, token, creationKey)`. Keep a stable
   creation key. It can open the existing Thread after restart. Register
   each editor once and give it just its own secret. Keep credentials out
   of page code, logs, prompts and AG-UI state.
2. The first registration selects the editor. Use `select(instance)` to
   choose another for future proposals. A registration lists a subset
   of approved names. Owners approve descriptions, data scope, closed
   input/output schemas, sharing and the approval mode at installation.
   Runtime tool definitions and tool results in chat input are rejected.
3. Run one reader per instance. Call `viewer(...).step()` serially while
   active, every few seconds when idle. Pass a [persistent receipt
   store](../examples/review-receipts.ts) outside the Working Tree. Call
   `offline()` on suspension. Presence also expires after 15 seconds or a
   service restart. Missing editors drop out of discovery. Existing calls
   wait for their original editor. Service tools remain independent.
4. Call `start(runId, messageId)` once for a new review. Inspect interrupts
   in the agent. The owner uses Weave to decide navigation. A UI just
   viewing the transcript never handles calls. After an interruption, use
   `agent.follow(turnId)` on that same Thread. The backend can call
   `state()` to read the selected ID and latest approved shared results.
   Raw context stays private to the tool path and model. The model can
   include information it reads in a reply or an approval request.
5. An editor writes a claim before acting and a receipt before uploading.
   An uncertain upload retries the same receipt. Once claimed, a poll
   returns only the call ID for reconciliation. A lost claim or a crash
   without a receipt yields an unknown outcome. An unclaimed cancellation
   withdraws dispatch. Cancellation after claim or two minutes without a
   result can end as unknown. Check the original editor before retrying.

`POST /v1/clients` accepts strict JSON. The Application token permits
`register`, `select` and `state` for its own Thread. The instance secret
permits `poll`, `offline` and `result` only. Polling is bounded to one
claim per response. The server keeps at most 32 registered instances per
Thread. A new installation revokes the old instances. Data scope is a
reviewable contract with the editor. Its handler must enforce the actual
selection and UI action. Use this interface only with a trusted editor.
