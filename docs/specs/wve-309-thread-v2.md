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
The CLI submits text. A paired owner view can also reference uploads in
the prompt. Only the owner can grant file or compute access, move a Thread,
or close it.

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

## Private resources

A [v2 frame](../../protocol/thread/v2.ts) of kind `resource` carries a
generation, request key and typed action. It requires an attached owner
view of a personal Thread. The reply is `resourceResult` with that key.
Missing, mismatched and unauthorized resources return `unavailable`.
An ID in a public entry grants no access by itself. These exchanges never
advance the replay cursor. Application bindings have no private reader.

* `html_render` publishes one Visual. The tool result carries the handle,
  revision, title, text alternative, optional height, byte count and SHA-256.
  Pi commits the body and revision with the tool result. Revising requires
  the handle and current revision. A stale revision fails. A viewer reads
  the exact entry, handle, revision and digest, checks the returned UTF-8
  bytes and displays them in the fixed sandbox. Never turn Markdown or
  arbitrary tool output into a page. Keep text available if reading fails.
  Closing the Thread preserves committed history.
* The app keeps up to 32 verified pages in memory per open view. Offline
  copies are labeled. Reconnecting asks for authority again. A different
  generation or a fresh view starts with an empty cache.
* Stage files with `upload` on the same connection as the subsequent
  submit or steer. The default inline store accepts JPEGs and UTF-8
  documents. The [personal Agent](../../durable/agent/README.md#files-in-a-message)
  also accepts other originals. It stores immutable PandoFS blobs per Thread
  and admits private references, small text and selected previews.
  Pi admits the prompt once, including
  model input, and publishes attachment metadata. Reuse the original key
  and payload to recover a lost receipt. An uncommitted upload disappears
  on disconnect. A published photo, document, `weave_media` result or
  reported edit is read by its originating entry, never by reopening the
  original path.
* Current file links use the active Working Tree grant. The reader pins
  the revision and rechecks the selection after I/O. `file` returns metadata
  and a short-lived, single-use ticket for the next chunk. Never splice
  chunks across revisions. A move, revoked grant or changed source can
  invalidate a read. `changes` compares the tree with its imported baseline
  or an explicitly authorized Git source. Opening files, comparing them and
  looking up parent or child Threads through `related` need no shell.

See the [paired app](wve-338-paired-ag-ui.md) for the shared presentation
and [local preview](../../durable/platform/README.md#visual-preview) for the
optional helper.

## Owner controls (WVE-310)

An authenticated directory client may also send `manage` after attaching.
It carries `generation`, `key` and one `change` of kind `setHome` (with
`sessionId`), `detachHome`, `useTemplate`, `useResources` or `close`. It shares the command receipt space.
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

## Discovering work (WVE-310)

The paired owner's directory accepts `{"kind":"features"}`. A client
probes again on reconnect. `overviewV1` permits a request like
`{"kind":"overview","before":null}`. Read newest reservations first,
up to 64 per reply. Pass the returned positive `before` cursor unchanged
until it is null. New reservations appear on a subsequent refresh.
Reject duplicate identities or a cursor that fails to advance. Older
authorities can still answer `list` and `bots`. A static placement needs
no directory. `processListV1` separately advertises the existing paged
Process list, so an authority without compute can still list Threads.

Each [ThreadOverview](../../protocol/thread/v2.ts) identifies a Thread once,
even if a Bot names it or several Sessions show it. It carries activity,
time of last reported change, Bot name, title and an optional decision
reference. A personal title uses up to 100 Unicode code points of the first
committed input with whitespace collapsed. A named Thread or an Application
Thread omits the input title. Drafts, queued text, tool arguments, question
text and approval details stay out of the listing. Reading summaries does
not attach conversations or request Process output.

Pi remains the only journal. Each authority reports its current head and
state into one replaceable directory row. Retrying an identical report
preserves the displayed time. A missing row still leaves the reservation
discoverable by ID. A report failure cannot block the turn. The next
successful observation or recovery can repair the listing.

A listing allows navigation only. To act on a decision, attach the original
Thread and compare the current generation, request ID and kind. A changed
or answered request requires a fresh look at the Thread. Never transfer an
answer to a new request. Keep local note titles and queries on the device.

## Turn into Bot

With `turnIntoBotV1`, an authenticated owner can send
`{"kind":"turnIntoBot","threadId":"…","name":"Scout","instructions":"","key":"…"}`
on the directory connection. Use the overview's optional
`canTurnIntoBot: true` to offer the action. The directory rechecks the
reservation and asks its authority whether it is open. Only personal root
Threads qualify. A one-off run, child, Application Thread, existing Bot
or closed Thread cannot acquire a name.

The directory records a unique case-insensitive name, standing instructions,
the active turn to exclude and the request key together. A matching retry
returns the original `bot` receipt even after closure. Reusing a key with
different fields fails. No name is held while waiting for the authority.
The first input title is removed from the overview and late reports cannot
restore it.

Pi checks for standing instructions at the first model request of a new
turn, including a queued follow-up. Once adopted, they stay in its private
policy alongside the existing Template. Ongoing calls, steers and approval
targets are unchanged. No new conversation, journal entry, schedule, model
invocation or additional grant is created by naming. Neither listing nor
replay exposes the instructions. Schedules continue to target the same ID.

## Resource selection

Probe `{"kind":"features"}` on a short-lived directory connection. Only
send the new Thread actions if the authority advertises `resourceChoicesV1`.
Old peers can reject unfamiliar frames. No public state or transcript row
contains an inventory. AG-UI and native conversations use this same owner
channel for resource management.

* A paired owner reads `resource` with `action.kind = resources`. The matching
  `resourceResult` carries a [ResourceChoices](../../protocol/thread/v2.ts)
  menu. Applications, closed Threads and guest views have no such access.
  A choice identifies one allowed combination of Working Tree, relative
  directory, Environment and version, Compute Profile and optional Computer.
  Null profile means files only. With a profile, null Computer lets placement
  choose. Reading, pinning and clearing a choice acquire no lease.
* A `useResources` change passes `choice` and the menu revision as `expected`.
  The authority checks generation and the original receipt first, then the
  current menu. Store the complete choice in Pi's policy document. Advance
  the private head so other views refresh. An intervening pin and reset
  invalidate an earlier menu even when the displayed choices match again.
* `inherit` clears the pin. Follow the home Session when present or the
  personal defaults otherwise. A pin survives home moves. A missing or
  changed offer blocks new operations until it becomes available or the
  person changes the choice. Keep the original target of a pending grant,
  revalidate its authority at execution and never move an existing Process.
* A paired client can bind `tree`, `directory`, `file` and `changes` reads
  to the same revision via `expected`. Verify before and after I/O. On a
  mismatch return `unavailable`. Published replies and Visuals keep their
  original journal identity independently of the current Working Tree.
* For a standalone launch, the directory's `process` action `resources`
  returns a separate menu with execution offers only. Accept a matching
  `choice` and `expected` together on `plan` without `tree`. Preserve the
  original plan on an identical retry. See [examples](../../protocol/api/README.md#resource-selection).

## Commands (WVE-325, WVE-362)

An optional `processId` on `toolStarted` identifies a command. The event
grants no access. On a directory advertising `computeV1`, a paired client
uses a `command` request for status, output and controls. Its byte cursor
is independent of Thread replay. Replaying the event never launches work
or sends input. Existing `process` requests can still address the same ID.

Pi calls `weave_exec` with a Computer ID, command, optional tree and
optional PTY. A quick command returns a result. A longer one returns
an ID and can outlive the turn. Opening or closing a view is passive.
The person's first input takes control. Handing input to Pi is an
explicit owner action.
See the [public operations](../../protocol/api/README.md#compute) and
[controller contract](../../durable/processes/README.md) for approval,
input epochs, time limits and publication.

## External Compute approval (WVE-357)

A paired directory advertising `computeGrantsV1` accepts owner-only
`compute` actions for [grants and reviews](../../durable/processes/grants/README.md).
The paired app polls pending reviews while Computers is open. The owner
answers the displayed command ID and exact reference. A stale decision
cannot be applied to a different request. A Process may carry an
`external` label alongside a null originating Thread. The label names the
requesting connection and grants no authority.

The `connect` action binds a pending [MCP authorization](../../durable/mcp/README.md)
to a new connection grant. A Terminal review carries `terminalControl`.
When true, approving it requires an explicit `allowControl` decision.
The connection may then send input while it owns the current epoch.
First owner input takes over. A connection cannot hand input back to itself.

These decisions live with Compute. They do not create a Thread, add a Pi
journal or let the requester submit a Thread approval. The connection
credential never appears in a v2 frame.
