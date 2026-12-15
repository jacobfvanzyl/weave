# Pi Durable

For native Weave Threads, see [the v2 contract, generation and recovery tests](native/README.md).

Node runs the strict TypeScript sources directly. The remaining `.mjs`
entry points forward existing launch commands to those sources. For
development, install the pinned dependencies with
`npm ci --prefix durable --ignore-scripts` and run
`npm run typecheck --prefix durable` with the repository Rust toolchain on PATH.

## Local ACP adapter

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

The [integration tests](../dispatcher/tests/durable.rs) start local workerd,
a disposable Dispatcher and a joined Host through a relay. A configured
`build` appends a line to a temporary file. The operations-only test drops
the first Host reply, restarts the Dispatcher and counts the writes. It
also cancels a wait while the Host is offline.

The client test uses the regular Rust Host client over the Dispatcher's
socket. It resolves and attaches to a Thread, prompts it, queues a follow-up
and detaches during a question. It stops the Dispatcher and replaces workerd,
reusing the object's SQLite storage. On reconnect it checks the journal
position, pending question, request key and queue. It answers once, follows
both turns and cancels a later sleeping turn. The test checks the build ran
once. Worker tests also evict the instance with two views and race their
answers.

The [bridge contract](../docs/specs/wve-175-dispatcher.md#operations-for-a-durable-object-wve-292-experimental)
describes the two grants. Prompts, answers, journal events and tool output
pass through the Dispatcher on carried connections. The object stores them
locally for this experiment and runs a scripted Pi model. Only the operation
name, key, target, task ID and bounded receipt cross the operations connection.
The executing Host keeps its code, working directory, credentials and receipt.
Command output can contain sensitive data. Use synthetic data only.

### Creating and finding Durable Threads

Use an isolated development Dispatcher and test Hosts with a harmless
`[host.operations.build]`. Join the Hosts first. Set `WEAVE_DISPATCHER_DIR`
to that Dispatcher's disposable directory and `HOST_ID` to the stable ID from
`weave hosts list --json`. Stop the development Dispatcher, then run from the
repository root after installing the test dependencies above.

```sh
node durable/worker/local.mjs "$WEAVE_DISPATCHER_DIR" "$HOST_ID" --placements
```

Append up to three more joined Host IDs to offer a choice of where to run
tools. The runner writes a private `durable.json` once and refuses to replace
one. It reserves eight single-use Thread IDs per Host, with separate client
and operation keys for each. Keep its stdin open. In a second shell, start
the built `weave dispatcher run` with the same directory and the usual
development listen settings.

In a Session in the paired app, open the New Block menu from a new tab or
split and choose **Durable threads…**. Name the Thread, select the Host for
tools and create it. **Open existing** adds a view of a Thread elsewhere.
Closing the Block or ending its Session leaves work running. **Close thread**
ends it permanently. Each Thread has its own Durable Object. The Session's
directory and files stay on its Host. The conversation remains reachable
even when the Host selected for tools is offline.

The CLI uses the same Dispatcher inventory. In a shell with the same
`WEAVE_DISPATCHER_DIR` and `HOST_ID`, try

```sh
weave threads list --durable --json
THREAD_ID=$(weave threads create --durable --compute "$HOST_ID" --name 'Release checks' --key checks-1)
weave threads prompt --durable --wait "$THREAD_ID" hello
weave threads read --durable "$THREAD_ID"
weave threads close --durable "$THREAD_ID"
```

Retry creation with the same name, Host and key to recover a lost reply.
Only explicit close retires the grant. Its ID cannot be reused. For a new
disposable pool, stop the development Dispatcher, close the runner's stdin
and start with a fresh test directory. Exiting the runner deletes the local
objects. This is a text-only experiment with a scripted model. Use synthetic
data. It needs no cloud deployment or paid model. `weave --agent durable`
still runs the local ACP adapter.

### Driving the single-Thread bridge by hand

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
With the runner still open, set `THREAD_ID` to the printed ID. In a shell
with the same `WEAVE_DISPATCHER_DIR`, use the existing client commands

```sh
weave threads list --host runtime:durable
weave threads prompt --host runtime:durable --key demo --wait "$THREAD_ID" hello
weave threads read --host runtime:durable "$THREAD_ID"
weave threads follow --host runtime:durable --json "$THREAD_ID"
```

Expect `Echo hello`. Run the same prompt with the same key to retrieve the
original turn. Stop following with Ctrl-C. Disconnecting a view leaves work
running. `weave threads cancel --host runtime:durable "$THREAD_ID"` cancels
a turn. `weave threads close --host runtime:durable "$THREAD_ID"` ends this
disposable Thread. This probe cannot reopen a closed Thread.

A prompt of `build first` also exercises the real configured operation.
After a successful build, a client can answer the form with `pending/answer`.
The Rust integration test demonstrates this. The build key `first` selects
the Host receipt. A different build key authorizes another execution.
The question is simulated and approving it releases nothing.

With `--operations-only` appended to the runner command, the client grant
is absent. The original test fixture then accepts newline-delimited JSON on
stdin, including `{"type":"submit","id":"turn-1","content":"build first"}`,
`{"type":"read"}` and `{"type":"answer","task":17,"content":"yes"}` with
the actual task number. Client mode disables these private mutations.

Stop the development Dispatcher, close the runner's stdin and discard the
test grant. The runner removes its temporary object storage on normal exit.
