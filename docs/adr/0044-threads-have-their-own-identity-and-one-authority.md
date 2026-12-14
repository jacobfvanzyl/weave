---
status: accepted
date: 2026-12-14
---

# Give Threads their own identity and one authority

An agent can reuse a session ID on another computer. A person can also view a Thread in a
Session on a different computer. Tying these identities together lets a layout change stop
unrelated work. Weave gives a new root Thread an opaque ID and addresses its runtime separately
(WVE-290, amending ADRs 0021, 0030, 0031 and 0041).

The Host running the agent remains the sole writer of its journal and the authority for its
turns and pending requests (ADR 0011). A local client still works without the Dispatcher.
The Dispatcher resolves the authority and carries a connection to it. A missing authority
means unavailable. Starting another agent would risk repeating effects and losing history.
Moving a running conversation or copying a provider's private files is outside this decision.

A Block showing another Host's Thread is a view. Closing it or ending the viewing Session
removes that view. Only an explicit Close Thread there can end the remote Thread. A local
Block and its Session retain their existing ownership rules. Older layouts remain local.

The Host keeps the mapping to current and retired ACP sessions private, including after
journal retention removes a transcript. Old references keep their Host and original ID.
A blank Thread can change ACP sessions. A prompted Thread must resume or load its recorded
conversation, even when starting over would be easier.
