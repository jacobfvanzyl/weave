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

The probe in `worker/` uses local Workers runtimes, a scripted model and
synthetic operation receipts. It needs no account, API key or running Host.
It has no deployment target. Choosing `--agent durable` still runs the local
ACP adapter.
