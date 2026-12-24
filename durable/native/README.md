# Native Pi Threads (WVE-309)

[Thread v2](../../docs/specs/wve-309-thread-v2.md) is the public
contract. The Node and Durable Object placements both run `Thread.open`.
The Dispatcher carries authenticated frames to the Worker. It owns no
agent, turn queue or transcript. The app, [native CLI](../../protocol/api/README.md)
and Dispatcher triggers use v2.

## Changing the contract

Edit [the TypeScript definitions](../../protocol/thread/v2.ts) for v2 (WVE-311).
Clients can import its types without pulling in Pi, Node or Cloudflare.
The [generator](../scripts/generate-thread.ts) translates records, tagged
unions and string literals into Rust. It treats numbers as nonnegative
integers in the JSON safe range. The existing Rust schema test emits JSON
Schema from those bindings. The authority uses that schema to validate
incoming frames and actions. Admission still checks the Thread, generation,
request key and supported prompt content.

From the repository root, use the pinned Rust toolchain with rustfmt and run

```sh
npm ci --prefix durable --ignore-scripts
npm run generate --prefix durable
npm run typecheck --prefix durable
cargo test -p weave-thread-protocol
```

Commit both generated files with any contract change. Typecheck compares
the Rust bindings with the TypeScript source. The Rust tests compare the
published schema with the bindings. V1 keeps its own Rust reader and schema.

## Try the recovery trace

Use the pinned Rust toolchain and Node 22.19 or newer. From the repository
root, with the development dependencies installed in `durable/`, run

```sh
cargo build -p weave-cli
export WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave"
export WEAVE_TEST_TRACE="$(mktemp -d)/events"
node --test durable/test/native.test.ts durable/worker/native-restart.ts
cargo test -p weave-thread-protocol --test native -- --ignored
```

The native restart suite covers schedule overlap, queued cancellation,
approval after a move, a lost acknowledgement and signed webhook retries.
It uses temporary storage, loopback and a deterministic provider.

The optional binary runs an isolated Dispatcher on a temporary Unix socket
with a single loopback grant. Without it, the test client authenticates
directly against local workerd. Each run needs a fresh trace path. Unset both
variables afterwards. The two files contain public events for synthetic data.
Rust checks the cursor order and final idle state in each trace, then compares
the public entries independently of live updates and generation IDs. No deployment, login, model charge or
real shell command is involved.

The client submits a command in Session A, queues a read and moves the
Thread to B while approval is open. After losing the process, it reattaches,
approves and disconnects again. The command updates A. The queued read sees B.
Retrying the answer returns the same receipt. Closing a view does nothing
to the running Thread.

## Ownership and persistence

* Provision a fresh private directory for each local Thread or a separate
  object named by its Weave ID. Use one writer. Back up the one local
  `pi.sqlite` database consistently, including its WAL. The separate
  `writer.sqlite` only holds a lock. Never open over an ACP history.
  The v2 runtime refuses a v1 directory or object. Keep it intact.
  For an old local test trace, read the public records with
  `sqlite3 -readonly native.sqlite 'SELECT record FROM events ORDER BY seq'`.
  There is no automatic conversion of running v1 work.
* The owner injects the model provider, model ID, reasoning effort, data
  choice, billing mode and turn limits separately from Session selection.
  The local Agent can grant a choice of model and effort within that same
  provider and account. Pi records the selected pair and any pending change
  in the private Thread policy. A change takes effect after the current
  turn settles, including when Pi starts a queued follow-up immediately.
  An explicit local output policy also lets the owner adjust the per-response
  limit while idle. Pi stores that choice with the model revision. The
  original creation binding, project guides and per-turn request limit stay
  pinned. This control is unavailable to applications and hosted grants.
  Each model request reserves its share of output before transport.
  The fixtures only allow synthetic input. The local adapter also accepts
  an explicit OpenAI API grant with consent to send data. No hosted
  subscription is enabled. Credentials stay outside journal and settings.
* The owner can set or detach a home, pin resources and close through
  [directory-backed CLI commands](../../protocol/api/README.md#create-move-and-close)
  or the embedded controls. Supply `resources()` with complete authorized
  [choices](../../docs/specs/wve-309-thread-v2.md#resource-selection)
  for an owner picker. The deployment still checks live grants and available
  Computers on each use. Keep `grantTree(id)` private to the owner.
  Notify each attached Thread with `sessionEnded(id)`. Multiple Threads
  can use the same Session service.
  `closeThread()` cancels the active turn and seals admissions. Background
  Processes and persistent Terminals remain accessible. Disposing a runtime
  preserves the Thread. CLI prompts use text. Paired owner views can also
  upload JPEGs and text documents, and resolve [private resources](../../docs/specs/wve-309-thread-v2.md#private-resources)
  by exact journal entry. Pi owns their bodies and publication history.
  The local pilot can add [private preview](../platform/README.md#visual-preview).
  Standalone publication also works without Chromium or a Computer lease.
* Pi owns input submissions, the inbox, live generation and committed entries.
  Weave records a command digest in the same Pi commit as admission. It
  stores private policy and the pinned operation in a conversation document.
  A tool must have committed its sleep before dispatch. Recovery signals
  the original task. Only Pi entries feed the public journal. Reconnecting
  clients replace partial output and the queue from a fresh snapshot.

## File and compute providers

The service factory receives the authenticated Thread ID for use as the caller
of [brokered Connections](../connections/README.md). It supplies a Session resolver and files. Compute and MCP
tools are optional. Without a compute service Pi omits `weave_shell`.
The deterministic implementation in [`fixture.ts`](fixture.ts) exercises the
contract on a single synthetic file. The opt-in [PandoFS file service](../../pandofs/README.md#native-pi-file-tools)
provides revision-pinned operations on a shared Working Tree. The [compute contract](../../protocol/compute/README.md)
defines how a provider can serve the shell tool with an approved placement.
For multiple Computers, inject [one shared pool](../../protocol/compute/README.md#placement-and-lifetime-wve-324)
through the Node service factory. Pi supplies the authenticated caller and
operation key. A `toolStarted` event can mean the approved call is still
queued. Cancellation withdraws that wait. A dispatched command still has
to settle on its original Computer.

To give Pi [shared Processes](../processes/README.md), supply
`processes: processTools(port, threadId)`. Pi uses `weave_shell` for a
fresh command, `background: true` for an independent Process and
`weave_terminal` for a persistent shell. It discovers scoped `process.*`
controls through `weave_api`. The Process controller resolves a launch
before Pi asks for approval. Pi records the original ID and approval
reference in its pending operation. A `toolStarted` entry can carry the
public Process ID, including before a queued command starts. A move never
changes the original approval. Only the authenticated device directory
can transfer input to a Thread.

1. Resolve the selected tree and relative directory using the Session's
   grants, or an explicitly granted tree when detached. File navigation,
   reads, search, edits, history and diffs never start compute. Shell calls
   require a compute policy. Resolve without acquiring the instance.
2. For a service with asynchronous `pin`, Pi first records the selection
   and grant reference, then looks up the revision outside the transaction.
   Recovery repeats this read against the saved selection. Cancellation
   discards its result. Bind an immutable target, revision, arguments and receipt key before
   asking for approval. Describe the target in a public summary. A move
   leaves the existing approval on the original target. A denial, expired
   grant or changed revision cannot authorize another operation.
3. Check the original grant and enforce the bound revision atomically at
   the provider before acting. Enforce path containment there as well.
   Return the acknowledged revision so future calls can require at least
   that revision. Keep credentials out of the target and the model.
4. After dispatch, recover by receipt key. Without proof, surface an
   unknown outcome. If a command produced edits, even on failure, persist the receipt
   and retry only idempotent publication. Release the model after publication
   so later reads see the changes. An MCP call without a receipt API cannot
   be automatically repeated after losing its response.
