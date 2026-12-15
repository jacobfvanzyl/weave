# Local durable agent

This opt-in ACP agent runs under the owning Weave Host. It accepts text prompts,
steers and follow-ups, calls the Host's advertised Weave tools, asks a person
through an ACP form and can sleep until a deadline. The Host keeps the queue,
policy, pending answers and transcript. Ordinary ACP agents work as before.

Use Node 22.19 or newer on the Host. In this checkout run
`npm ci --prefix durable --omit=dev --ignore-scripts`. Give the Host access to Node on
its PATH. Add a config agent in `~/.config/weave/config.toml`, using your own
absolute paths and a model ID supported by the pinned OpenAI Responses provider.

```toml
[agents.durable]
command = "/absolute/path/to/weave/durable/weave-durable.mjs"
[agents.durable.env]
WEAVE_DURABLE_MODEL = "gpt-5-mini"
WEAVE_DURABLE_KEY_FILE = "/absolute/path/to/private/openai-api-key"
WEAVE_DURABLE_REQUESTS = "8"
WEAVE_DURABLE_OUTPUT_TOKENS = "16384"
```

Keep the **model API key** alone in a private file (mode 0600) outside the
repository. The adapter reads it locally and passes it explicitly to the
provider. Never put the secret in agent configuration, which the Host can
record. The adapter does not use a vendor CLI login. Choosing this agent sends
conversation content, tool definitions and results to the configured model
provider for **billable API use**. It does not deploy a cloud runtime.

```sh
weave --agent durable
weave run --agent durable "List my current Threads"
weave --agent durable --resume
```

Both positive integer limits are required. The example allows eight model
requests per turn, reserving 2,048 output tokens per request. The allowance
is the total divided by requests, rounded down, with at least 16 per request.
Retries use another reservation. Unused output tokens expire with the request.
Input tokens and provider pricing vary, so these limits do not cap dollar cost.
A resumed turn retains its original limits. Use the same model to reopen it.

## Recovery

Private local data lives in `$XDG_STATE_HOME/weave/durable/<session-id>/`
(default `~/.local/state/weave/durable/`, override the base with an absolute
`WEAVE_DURABLE_DIR`). Each session keeps Pi's checkpoint tables, tool receipts,
model budgets and conversation content in SQLite. Protect it like the Host
journal. The Host keeps a private `.turn` file next to that journal until the
turn ends. Keep both together for backups. See [ADR 0045](../docs/adr/0045-checkpoint-a-turn-in-a-local-acp-agent.md)
before changing the version or restoring state.

After an adapter exit, recover the Thread with the normal resume command. On
Host startup active checkpointed turns are taken up automatically. Committed
model steps appear in order. An interrupted stream may cost another request.
Weave labels incomplete output. A lost tool reply leaves an uncertain outcome
unless a durable operation receipt can resolve it. Remote operations use the
same Host ID and key through the Dispatcher and require the existing execute
policy. Cancelling the turn stops waiting. Use the operation's explicit cancel
tool to stop work already accepted by another Host.

## Local tests

From the repository root, after installing the pinned dependencies, run

```sh
npm test --prefix durable
cargo test -p weave-host --test daemon checkpointed_turn -- --ignored
```

These use Pi's simulated model, temporary storage and isolated Host state.
The production entry point has no test-mode switch.

## Local Durable Object experiment

To run the [WVE-292 compatibility proof](../docs/research/pi-durable-in-a-durable-object.md)
with the development dependencies installed, run

```sh
npm ci --prefix durable --ignore-scripts
npm run test:worker --prefix durable
```

The Worker tests run a scripted model with synthetic receipts. To connect a
real Dispatcher to a SQLite-backed object in local workerd and run an operation
on a real, isolated Weave Host, also run

```sh
cargo test --test durable -- --ignored --nocapture
```

The [integration test](../dispatcher/tests/durable.rs) creates its own Dispatcher
directory, joins a Host through a relay, and configures a single `build` operation
that appends a line to a temporary file. The [local runner](worker/local.mjs)
binds loopback, creates an exclusive, owner-only grant, and accepts prompts,
cancellation, reads and human answers on its private stdin. The Dispatcher
connects to the object over an authenticated WebSocket. The test drops the first
Host reply, restarts the Dispatcher, answers the question, checks the queued
follow-up and counts the actual writes. It also cancels a pending call while the
Host is unavailable. The test directories and grant are disposable.

The [bridge contract](../docs/specs/wve-175-dispatcher.md#operations-for-a-durable-object-wve-292-experimental)
describes the opt-in. Only the operation name, key, target and task identifiers
and bounded receipt travel over this socket. The Host keeps its code, working
directory, credentials and receipt. Its output goes back to the object and can
include sensitive data. The object stores the prompt, result, question, answer
and Pi history locally in this experiment. Use synthetic data only. There is no
deployment target, live model or change to webhook ingress. Choosing
`--agent durable` still runs the local ACP adapter. Existing clients cannot
attach to this experimental Thread yet.

### Driving the local bridge by hand

For an isolated development Dispatcher and a test Host that has joined it,
choose a harmless `[host.operations.build]` on that Host. Set
`WEAVE_DISPATCHER_DIR` to the disposable Dispatcher's directory and
`HOST_ID` to the test Host's stable ID. With that Dispatcher stopped, run

```sh
node durable/worker/local.mjs "$WEAVE_DISPATCHER_DIR" "$HOST_ID"
```

The runner writes its grant once and prints the Thread ID and loopback
origin. Start the built `weave dispatcher run` in another shell with the
same development directory and its usual development listen settings.
Send one JSON object per line to the runner. Wait for `{"type":"waiting"}`
to return `true`, then try

```jsonl
{"type":"submit","id":"turn-1","content":"build first"}
{"type":"read"}
```

Repeat the read until `pending` contains a `weave_ask`. Answer with
`{"type":"answer","task":17,"content":"yes"}`, replacing 17 with that
request's task number. A new turn using `build first` reads the previous
receipt. A different key authorizes another execution. Stop the development
Dispatcher, close the runner's stdin and discard the test grant. The runner
removes its temporary object storage on normal exit.
