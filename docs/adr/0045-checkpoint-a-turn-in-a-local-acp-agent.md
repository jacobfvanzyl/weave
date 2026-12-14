---
status: accepted
date: 2026-12-14
---

# Resume a checkpointed turn through ACP

ADR 0011 left the owning Host in charge of a Thread. For WVE-291 the person
can choose a local agent that checkpoints its own work. The Host still decides
which turn runs, keeps the queue, arbitrates answers and replays its journal.
A capability negotiated over ACP lets it present the same turn ID again after
a crash. Ordinary agents keep the interrupted-turn rules in ADR 0011.

[Pi Durable 1.10.0](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md)
has the sleeps and external signals the [November evaluation](../research/pi-its-control-surface-acp-and-pi-durable.md)
was waiting for. In isolated process kills with its fake model, a parked call
kept a queued steer and took one answer. An expired wait refused late answers.
An unsafe call cut off after its effect reported interruption. A model stream
left an aborted entry and spent a second request to finish. Charge every
attempt to an explicit budget. Use a separate API key only when configured.
Pi's live view coalesces updates and skips missed events on reconnect, so
the Host must be able to recover committed output independently of that view.

## Storage and recovery

Pin the adapter and its dependencies. One writer holds each local session.
[Pi's changelog](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/CHANGELOG.md)
records incompatible task versions in 1.6 and an automatic SQLite schema 3
migration in 1.8. Check a Weave format and package version before opening
Pi. Reject missing, newer or incompatible state. Never silently start over.
Before upgrading, quiesce the Host, back up the complete session directories
(including WAL files), Host journals and pending state together, and test
recovery of active turns on copies with the new reader. A downgrade requires
the previous binaries and matching backup. Reconcile any effects since the
backup by their original operation receipts before resuming. Restoring an
older snapshot alone can repeat work.

An accepted external operation can outlive the adapter. Use the target's
receipt for the same key. An interrupted call without a safe way to check its
result stays visibly uncertain. Closing a viewing Block still follows ADR 0044.
