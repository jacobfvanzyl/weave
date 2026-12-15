# What to borrow for a native Thread

WVE-308, 15 December 2026. Sources inspected on this date. These are protocol
design references. Weave does not claim wire compatibility with any of them.

## Resume during a tool call

A phone sees the beginning of a reply. It disconnects while the model asks
to run a build. The Mac approves it. The phone comes back just as the build
prints output. What does the phone need to reconstruct?

* [Codex app-server's reconnect handling](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md)
  restores starts for unfinished items missing from a resume response.
  Approval requests have their own identity and can be shown again after
  reconnect. The [turn types](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/turn.rs)
  also separate a turn's status from its surrounding Thread.
  Weave uses one ordered history to recover the proposal, decision and start
  before any output. A request may outlive every client.
* [Vercel AI SDK's stream processor](https://github.com/vercel/ai/blob/main/packages/ai/src/ui/process-ui-message-stream.ts)
  looks up tool invocations by call or approval ID. Its
  [wire examples](https://ai-sdk.dev/docs/ai-sdk-ui/stream-protocol) also
  distinguish partial tool input from available input. A Weave proposal names
  one fully prepared operation. Its public summary is for display. Only the
  authority can dispatch the associated private operation.
* [Claude's Messages stream](https://platform.claude.com/docs/en/build-with-claude/streaming)
  brackets deltas with a block start and stop and indexes the block inside
  one response. Weave brackets visible text too. A part ID lasts through a
  whole Weave turn, which can span multiple model responses. A part on its
  own says nothing about whether the turn finished.
* [AG-UI lifecycle events](https://docs.ag-ui.com/concepts/events) distinguish
  interrupted runs from normal completion. In Weave a question awaiting an
  answer is still in the same turn. Closing a view cannot end it. A terminal
  interruption means automatic continuation of this turn has stopped.

## Resume after losing a process

[Pi Durable 1.10.0](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md)
commits tool intent and distinguishes safe replay from interruption. Its
conversation view has a bounded window. A consumer can fall behind that window.
Even a complete Pi entry history would omit work Weave has accepted but
has yet to submit to Pi. The
[existing Worker](../../durable/worker/thread.mjs) already separates the
Weave journal from Pi's cursor. The
[local adapter](../../durable/updates.mjs) can emit multiple updates per entry.

Accordingly the Thread authority assigns sequence numbers to **committed
Weave events**. Pi's entry and part identifiers are internal deduplication
inputs when projecting entries. Never infer completion from silence, connection
loss or model stop. A missing tool receipt requires reconciliation. If the
outcome remains unknown, record it explicitly and prevent successful completion.

See [ADR 0047](../adr/0047-native-thread-protocol.md) and the
[wire contract](../specs/wve-308-native-threads.md).
