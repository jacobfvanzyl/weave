# Native Thread protocol v1

[ADR 0047](../adr/0047-native-thread-protocol.md) · [Rust contract](../../protocol/thread/src/lib.rs) ·
[JSON Schema](../../protocol/thread/thread.schema.json) · [Example exchange](../../protocol/thread/examples/approval.jsonl)

The [v2 contract](wve-309-thread-v2.md) supersedes this version for native Threads.
The v1 reader remains available for saved traces.

This is the first client contract for one existing Thread. It defines
admission, streaming and recovery. It is independent of the connection,
agent SDK and compute provider.
Thread discovery, creation, close, model settings, client authentication and migration of the
current Host v3 methods remain outside this first contract.

## Addressing and versions

Every frame has `protocol: "weave.thread.v1"`, the opaque Weave `threadId`
from ADR 0044 and a `body` discriminated by `kind`. The caller's identity
and rights come from the authenticated transport. Only the authority sends
events. Unknown versions, fields or kinds fail closed. A reader must never
advance past something it cannot interpret. Agree on a new protocol version
before introducing another variant. Never send these frames to a v3 peer
or append them to a v3 journal.

The Thread ID persists across connections. A journal has an opaque nonempty
generation ID that changes on replacement. Positions are scoped to the Thread
and journal. An event has a one-based contiguous `seq`, a Unix millisecond
`at`, a `turnId` and a typed `event`. Use sequence for order. Integers
must fit the exact nonnegative JavaScript range through 2^53 − 1. All IDs
and request keys are nonempty, case-sensitive strings.

## Attach and resume

1. Send `attach` with optional `after: { journal, seq }`. Omission requests
   the complete journal. Position zero precedes the first record.
2. The authority captures the head and subscribes the connection in one
   serialized step. Buffer newer events until replay completes. For a foreign
   generation or a cursor ahead of the head, send `resetRequired` with the
   current head. Discard the old projection and reattach without a cursor.
   A missing authority is unavailable. Never create a replacement Thread to
   satisfy this request.
3. Replay every record strictly after the cursor through the captured head,
   then send `attached` with that head and release live events in order.
   A client with no retained projection must request full replay. Never use
   a bare cursor to skip the events needed to rebuild open parts or requests.
   V1 requires the complete generation to be available for initial replay.
4. Persist the applied position with its projection. Ignore an identical
   redelivery. On a gap reattach from the last contiguous position. A different
   record at an applied position signals corruption. Stop and report it.
   Replaying events cannot invoke a tool, advance a model or grant permission.

In the [example](../../protocol/thread/examples/approval.jsonl) the client loses
its connection after event 4, partway through a sentence. Its next attach
receives events 5–7, including an approval bound to call `c`. The client
sees one pending decision at the replay boundary. A second device arriving
after event 8 can reconstruct the same call with the decision already settled.

## Command admission

Only clients send `command`. Each carries the current journal generation,
a caller-chosen `key`, a `turnId` and an `action`. Serialize admissions
at the Thread authority. Authenticate and authorize first. Within that
generation use the following rules.

* Look up the key before checking whether the turn is still live. A repeated
  turn ID and identical typed action under that key receives `accepted`
  with the original position. A different payload receives `rejected`
  with `keyConflict`. A stale generation cannot target a later one.
* For a new key validate the action and atomically commit its
  `commandAccepted` event, receipt and work to deliver. Acknowledge only
  after commit. The event drives the projection. A receipt never advances
  the replay cursor. A rejection creates no event. Retry a lost response
  with the same key, including after restart.
* `submit` reserves a fresh turn ID and appends a nonempty prompt to the
  queue. Even an idle Thread records admission before `turnStarted`.
  Start only the oldest queued turn, with at most one running. `steer`
  adds input to that running turn. Reject a stale turn without redirecting
  the steer to whichever turn happens to be active.
* `answer` targets one open request in that turn. Only a decision can
  resolve an approval and only text can answer a question. The first
  committed resolution wins. A late answer gets `requestClosed` while
  that turn remains active, otherwise `staleTurn`. The authority may
  withdraw an expired or obsolete request.
* `cancel` removes a queued turn or begins cancellation of the active turn.
  Stop accepting input and proposing or starting work. Allow output and
  receipts from started calls to drain. Closing a remote Block or losing
  the connection has no cancellation semantics.

## Output, operations and completion

Part, call and request IDs each have their own namespace within a turn and
cannot be reused there. Bracket visible assistant text with `textStarted`
and `textEnded`. Append each `textDelta` only to its open part. Multiple
parts and tools may interleave. Coalesce output before committing a record.
Never turn provisional model tokens into a second copy of committed text.

A `toolProposed` event binds a call ID to a tool, public summary and optional
approval ID. Bind the actual immutable operation, target, revision and scope
privately before asking. Moving a Thread leaves an existing approval bound
to its original target and revision. Recheck that grant before dispatch.
A changed target or operation requires fresh policy evaluation and a new
proposal. Rejection or withdrawal ends that proposal.
For a call without an approval the authority must already have checked policy.
No client can dispatch an operation by supplying a display summary.

Commit `toolStarted` before dispatch, with a stable mapping to the original
operation receipt. Allow `toolOutput` only between start and `toolEnded`.
On restart reconcile against that receipt. An unresolved effect ends as
`unknown` and must never be automatically repeated. Cancellation cannot
establish that a side effect was prevented.

Every started call needs a terminal outcome before `turnEnded`. Completion
requires closed text parts, settled requests and known tool outcomes. A
failed tool can be handled within a successful turn. Cancellation requires
a prior cancellation command. Failure, interruption and cancellation leave
partial output visible and close outstanding questions and unstarted work.
A wait, eviction or model response boundary does not end a turn.

Only public, replayable content belongs in the journal. Text answers are
visible to every authorized attached client. Keep secrets, provider payloads,
private reasoning, raw tool arguments and private checkpoints out. Redact
summaries and output before persistence. An attachment ID identifies content
and requires a separate authorization check. It conveys no read permission.

## Conformance

[Journal](../../protocol/thread/src/replay.rs) is an in-memory reference for
ordered replay and command checks. A production authority must also provide
atomic storage, policy, delivery and operation reconciliation. Assign stable
source identities when projecting committed Pi entries so reprocessing a
checkpoint cannot create a duplicate at a new sequence.

Run `cargo test -p weave-thread-protocol`. After an intentional contract
change regenerate the schema with
`UPDATE_THREAD_SCHEMA=1 cargo test -p weave-thread-protocol --test schema`.
Review the diff and check version compatibility before publishing.
