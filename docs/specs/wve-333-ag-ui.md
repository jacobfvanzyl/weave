# AG-UI over Thread v2

[ADR 0049](../adr/0049-ag-ui.md) · [Native contract](wve-309-thread-v2.md) ·
[Translation](../../durable/ag-ui/) · [Conformance](../../durable/test/ag-ui.test.ts)

This profile targets AG-UI protocol 1.0. The TypeScript packages are pinned at
1.0.5. Validate run input against the official schema before mapping it to a
command. Use [interrupts](https://docs.ag-ui.com/concepts/interrupts) for
questions and approvals. A native interrupted turn is terminal and cannot
be resumed by answering an AG-UI interrupt.

## Admission

* The transport authenticates a caller and authorizes a single Thread before
  attaching. Get a complete state and use its generation. A client-provided
  transcript, context, shared state, resource reference or forwarded property
  cannot select a different target or grant permission.
* A new run submits only the last user message. Require a fresh message ID
  outside the reserved `weave/` namespace, a run ID, and text. The initial run
  and message IDs identify a turn. Retry an ambiguous submission with both IDs
  and the same text. Native receipts reject a changed command under that key.
  Branching and arbitrary runtime tools are outside this profile.
* Run input during a pending request must answer it. Use the interrupt ID
  issued for that Thread, generation, turn and request. Submit one response
  for the one open request. A question takes a nonempty string. An approval
  takes `{"approved":true}` or `{"approved":false}`. Abandoning a proposed tool
  denies it. To stop the turn itself use explicit cancellation. The native
  command receipt binds an answer to its request independent of the new run
  ID. A competing answer cannot displace it.
* The authority revalidates the original target before acting. Approval only
  permits an attempt. Authority loss and disconnection grant no right to start
  work elsewhere. Never infer completion from a dropped stream.

## Projection

| Native source | AG-UI output |
| --- | --- |
| Thread ID | Same threadId on every run |
| Turn ID | Optional weave:turn metadata on RUN_STARTED |
| Committed input, steer or text answer | User message in an authoritative message snapshot |
| Draft or queue change | Replace state.weave, including partial and queued, even at the same head |
| Committed assistant text | TEXT_MESSAGE_START, CONTENT and END with a stable ID |
| Public proposal | Server-owned call with the public summary in place of raw arguments |
| Pending question or approval | RUN_FINISHED with an input_required or tool_call interrupt |
| Denial or settled tool | TOOL_CALL_RESULT with the public outcome, matched to the original call |
| Process link | Reference in state.weave.processes, subject to separate native access |
| Turn completion | RUN_FINISHED with success |
| Failure, cancellation, interrupted turn or uncertain effect | RUN_ERROR carrying a stable code |

Each response begins with RUN_STARTED. Publish only batches through a native
state watermark. Discard a partial batch on loss and resume from the last
complete head. Entries can have gaps. On reset discard the view, including
pending requests. A fresh connection reconstructs history from the authority.
A history read returns snapshots in a finite read-only run marked
`weave:history`. Its success describes the read. Check state.weave.active
for ongoing work. Never dispatch from a snapshot or replay live tool events.
Draft text can be revised or cleared before commit. Keep it outside committed
messages so a merging client cannot retain an abandoned prefix.

Keep queue mutation, steering, cancellation, placement and Process controls
on the native interface. Treat unknown tool outcomes as requiring receipt
reconciliation. A viewer must never retry the effect.

## Verification

Run `node --test durable/test/ag-ui.test.ts` and the [native recovery
trace](../../durable/native/README.md#try-the-recovery-trace). The first
uses the official client reducer, event validators and local Pi SQLite.
The Worker trace resumes the same kind of pending request through an
isolated Dispatcher after workerd restart. Both use synthetic data.
