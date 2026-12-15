# Native Pi Threads (WVE-309)

[Thread v1](../../docs/specs/wve-308-native-threads.md) is the public
contract. The Node and Durable Object placements both run `Thread.open`.
The Dispatcher carries authenticated frames to the Worker. It owns no
agent, queue or transcript. Existing app and CLI commands still speak Host
v3 and use their existing history readers until WVE-310.

## Try the recovery trace

Use the pinned Rust toolchain and Node 22.19 or newer. From the repository
root, with the development dependencies installed in `durable/`, run

```sh
cargo build -p weave-cli
export WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave"
export WEAVE_TEST_TRACE="$(mktemp -d)/events"
node --test durable/test/native.test.mjs durable/worker/native-restart.mjs
cargo test -p weave-thread-protocol --test native -- --ignored
```

The optional binary runs an isolated Dispatcher on a temporary Unix socket
with a single loopback grant. Without it, the test client authenticates
directly against local workerd. Each run needs a fresh trace path. Unset both
variables afterwards. The two files contain public events for synthetic data.
Rust applies each event twice and compares the two traces, ignoring timestamps,
Thread IDs and journal generation IDs. No deployment, login, model charge or
real shell command is involved.

The client submits a command in Session A, queues a read and moves the
Thread to B while approval is open. After losing the process, it reattaches,
approves and disconnects again. The command updates A. The queued read sees B.
Retrying the answer returns the original position. Closing a view does nothing
to the running Thread.

## Ownership and persistence

* Provision a fresh private directory for each local Thread or a separate
  object named by its Weave ID. Keep the local journal and Pi databases,
  including WALs, together. Use one writer. Never open native state over
  an ACP history. Restore a consistent backup of both databases together.
* The owner injects the model provider, model ID, reasoning effort, data
  choice, billing mode and turn limits separately from Session selection.
  Each model request reserves its share of output before transport.
  The fixtures only allow synthetic input. The local adapter also accepts
  an explicit OpenAI API grant with consent to send data. No hosted
  subscription is enabled. Credentials stay outside journal and settings.
* Use the owner's private `setHome(id)`, `setHome(null)` and `grantTree(id)`
  controls. Notify each attached Thread with `sessionEnded(id)`. Views cannot
  choose a target. Multiple Threads can use the same Session service.
  `closeThread()` cancels work and seals admissions. Disposing a process
  preserves the Thread. The native client currently accepts text only.
* Pi commits checkpointed tool sleeps before Weave proposes work. SQLite
  commits the command key, accepted event and private work together. The
  journal tracks Pi entries and streamed prefixes separately. Recovery
  reuses submission IDs and signals the original task.

## File and compute providers

The service factory supplies a Session resolver, files, compute and optional
MCP tools. The deterministic implementation in `fixture.mjs` exercises the
contract on a single synthetic file. WVE-293 and WVE-294 own the persistent
tree and compute backends.

1. Resolve the selected tree and relative directory using the Session's
   grants, or an explicitly granted tree when detached. File navigation,
   reads, search, edits, history and diffs never start compute. Shell calls
   require a compute policy. Resolve without acquiring the instance.
2. Bind an immutable target, revision, arguments and receipt key before
   asking for approval. Describe the target in a public summary. A move
   leaves the existing approval on the original target. A denial, expired
   grant or changed revision cannot authorize another operation.
3. Check the original grant and enforce the bound revision atomically at
   the provider before acting. Enforce path containment there as well.
   Return the acknowledged revision so future calls can require at least
   that revision. Keep credentials out of the target and the model.
4. After dispatch, recover by receipt key. Without proof, surface an
   unknown outcome. If a command completed with edits, persist the receipt
   and retry only idempotent publication. Release the model after publication
   so later reads see the changes. An MCP call without a receipt API cannot
   be automatically repeated after losing its response.
