# Native Thread protocol v2

[ADR 0047](../adr/0047-native-thread-protocol.md) · [TypeScript contract](../../protocol/thread/v2.ts) ·
[Generated Rust bindings](../../protocol/thread/src/v2.rs) ·
[JSON Schema](../../protocol/thread/thread.v2.schema.json) · [Recovery trace](../../durable/native/README.md)

A client opening a Thread needs the committed conversation and what is happening
now. The Thread authority reads both from Pi Durable. It exposes only public
fields over the authenticated transport. The Dispatcher forwards frames.

Every frame carries `protocol: "weave.thread.v2"`, the opaque Weave `threadId`
and a typed `body`. Reject unknown versions, kinds and fields. Positions are
nonnegative integers in the exact JSON range through 2^53 − 1. IDs and keys
are nonempty, case-sensitive strings. A generation identifies one incarnation
of a Thread and survives a restart.

## Connecting and resuming

1. Send `attach` with the last saved `after: {generation, entryId}`, or omit
   it to read from the beginning. Zero precedes the first entry. A different
   generation or a position ahead of the authority yields `resetRequired`.
   Discard the stale view and attach from the beginning. Never resend an old
   command under a new generation.
2. Append each `entry` after the saved position, in order. Deduplicate by
   Thread, generation and entry ID. IDs can skip because the authority filters
   private entries and Pi shares an ID space across records. An assistant
   message belongs to the preceding input in conversation order. A previous
   turn's outcome may follow placement of the next input. Match outcomes by
   turn ID. Tool and question IDs link proposals, answers and results.
3. A `state` completes attachment. Its `head` covers every entry through the
   same commit, including private ones. Save the head only with the public
   entries it covers. On connection loss resume from the last saved head.
   Apply the same rules to later batches over the open connection.
4. Replace the **entire** live view on each state, even with an unchanged
   head. It contains the active turn ID, queued inputs and steers, pending
   request ID, partial assistant text, nullable home Session ID and closed
   flag. Show the pending
   request using the matching question or proposal in the journal. An empty
   partial clears a draft. Display committed text once. A reconnect can skip
   intermediate drafts or show revised text.

For example, a client at entry 15 may receive another state at 15 with a
new queued prompt. After reconnecting from 15 it receives the current queue
even if no new entry was committed. When Pi places that prompt, its input
appears in the journal and the next state drops it from the queue.

## Commands

After attachment send `command` with the current `generation`, a unique `key`,
a `turnId` and the [existing typed action](wve-308-native-threads.md#command-admission).
The native runtime accepts text prompts only. Only the owner can grant file or
compute access, move a Thread, or close it.

* The authority commits the action and its receipt together. Retry an
  uncertain command with the same key and payload. A match returns
  `accepted {key}` again, including after restart. A changed payload yields
  `keyConflict`. A receipt never advances the cursor. A stale generation
  yields `staleGeneration`.
* Submit reserves a fresh turn ID. Steer targets the active turn and retains
  its budget, even if Pi needs another generation to process it. Cancel
  withdraws a queued input or cancels the active turn after any started
  operation settles. Other follow-ups remain queued.
* The first valid answer to an open request wins. An approval stays bound to
  its original target across moves, detachment and recovery. Revalidate the
  grant before dispatch. An unknown operation outcome fails the turn.
* Reattach, replay and closing a view never authorize or repeat work. Close
  Thread cancels remaining work and seals the Thread. Its journal stays readable.

## Owner controls (WVE-310)

An authenticated directory client may also send `manage` after attaching.
It carries `generation`, `key` and one `change` of kind `setHome` (with
`sessionId`), `detachHome` or `close`. It shares the command receipt space.
The authority derives owner access from the connection. Ordinary views
cannot grant themselves that access. A home change replaces `state.home`
even if the journal head stays unchanged.

Creation precedes attachment. The [directory](../../protocol/api/README.md)
accepts `create` with a key and `list` on a separately authenticated channel.
The Dispatcher checks the directory's claim before connecting a dynamic
Thread. A directory failure cannot transfer authority to a Host. A child
call uses the child's normal command admission with a pinned generation.
The relationship is checked independently of any home or compute assignment.

Host v3 and [native v1](wve-308-native-threads.md) keep their own formats.
Never reinterpret a v1 sequence number as a v2 entry ID.

## Processes (WVE-325)

An optional `processId` on `toolStarted` links to a shared Process.
The event grants no access. A paired client uses the authenticated
directory's `process` request to inspect it and resume output. Its
byte cursor is independent of Thread replay. Replaying the event
never launches work or sends input.

A fresh Pi command follows the active turn until moved to the background.
Background Processes and persistent Terminals can outlive their Thread,
Session and every viewer. Opening a view is passive. The person's first
input takes control. Handing input to Pi is an explicit owner action.
See the [public operations](../../protocol/api/README.md#processes) and
[controller contract](../../durable/processes/README.md) for approval,
input epochs, time limits and publication.
