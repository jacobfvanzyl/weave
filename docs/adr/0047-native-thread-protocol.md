---
status: accepted
date: 2026-12-15
---

# Weave owns the Thread protocol and runs Pi Durable directly

Weave needs to keep work, pending answers and replay intact when the computer
executing a command changes. We choose Pi Durable as the sole agent loop and
give clients a [native Thread protocol](../specs/wve-309-thread-v2.md)
owned by Weave. This replaces the ACP requirement in ADR 0011 and makes the
adapter in ADR 0045 a migration step.

## One journal per native Thread

WVE-309 uses Pi Durable entries as the Thread journal. Copying them into a
second journal would require reconciling two records after interruption.
Weave stores its own decisions and tool outcomes as display entries, and
keeps grants, receipts and request limits in private Pi documents. Clients
can reconstruct committed work and replace their live view on reconnect.
They give up replay of individual streaming updates.

## A native Bot is one long-lived Thread

ADR 0028 gave a Bot a separate record so it could replace its agent's
conversation and recover context from a directory on one Host. Pi keeps the
conversation across restarts. For native Bots (WVE-310), the directory binds
a name and optional standing instructions to a single Thread ID. Pi receives
the instructions alongside the tool policy. Authority, permissions and
approvals follow ordinary Thread rules. A name grants no additional access.

This supersedes ADR 0028 for native Bots. The trade-off is that closing the
Thread ends the Bot. The directory retains its name for lookup. Creating a
new Bot takes a new name.

A schedule or webhook rule resolves a Bot name to that Thread ID when
configured. The Dispatcher keeps the timers and verified receipts, then
submits ordinary v2 commands to Pi. It pins a replay cursor before sending
and reuses the same command key after a lost reply. Pi owns admission,
queueing, approvals and history. The Dispatcher follows scheduled turns
to their outcome so it can apply the existing overlap and failure rules.
A native directory disables the ADR 0028 Bot commands and tools. Host-only
installations keep the earlier behavior during the migration.

## Consequences

* Keep one authority per Thread and the remote Block rules of ADR 0044.
  The authority can run in a Durable Object or locally. Compute, storage of
  project files, model selection and the lifetime of the Thread are separate
  choices. The Dispatcher routes requests. It never takes over a turn when
  the authority is offline.
* We give up launching arbitrary vendor agents. MCP remains available for
  tool integration. Keep credentials, private model state and operation receipts
  outside the public journal. Placement must respect the person's data and
  billing choices and the provider's supported authentication methods.
* WVE-308 specifies the contract. WVE-309 connects Pi directly. WVE-310
  migrates consumers and removes ACP. Until then the Host v3 protocol and
  historical journals keep their current readers. Offer explicit continuation
  in a new Thread from visible context, without implying that vendor state
  or outstanding permissions carried over.

[Prior art and recovery cases](../research/2026-12-15-native-thread-protocol.md)
