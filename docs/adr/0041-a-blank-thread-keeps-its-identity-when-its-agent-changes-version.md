---
status: accepted
date: 2026-12-13
---

# A blank thread keeps its identity when its agent changes version

A person can already have a Block, a draft with files and several devices attached before
sending the first message. Some agents save nothing before the first prompt. Refusing to
reopen in that case protected the old process, but required the person to rebuild that work.

The id of the first ACP session remains the thread id (amending ADR 0021). For a blank thread,
the Host prepares a fresh ACP session in the new process before it gives up the old one.
It reuses the directory, additional roots and server setup, and reapplies settings the new
agent still offers. Failure leaves the original process available. The moment a prompt has
started, the existing resume or load rules apply. A failed resume must never silently start
a new conversation.

## Consequences

- Every client keeps the same Block, thread id and journal. No client transfers a draft,
  sends a placeholder message or races another device to replace a Block.
- The Host records replacement ACP ids privately in the journal, uses the current one when
  talking to the agent, and maps it back to the thread when listing and delivering events.
  Subagents, protocol traces and the agent's own storage retain their original ids.
- The association lives as long as the journal. If it is eventually pruned, an agent
  may still offer a saved conversation under its own id, as it does for other history
  the Host no longer knows.
