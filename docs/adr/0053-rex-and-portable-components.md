---
status: accepted
date: 2026-12-23
---

# Prefer Rex while keeping Weave components portable

Rex is our first choice for composing interactive work and connecting the
person's computers. For every Weave capability, treat the transport and
the surface that presents it as independent choices. A native app could
still use a Rex connection. A Rex Block could use a local library or
reach a service over another transport.

## Where to draw the boundaries

* **Component.** Keep the data model, stable identities, operations and
  recovery rules with the component that owns the work. Share client code
  for grouping Threads by Project, following changes and tracking pending
  decisions wherever practical. A caller should be able to use that code
  without starting Rex or parsing a terminal.
* **Transport.** Prefer Rex discovery, Block methods, events, streams and
  forwarding where they fit. Keep connection details in the adapter.
  Changing routes preserves the operation's meaning, authorization checks
  and retry guarantees. Reaching a computer grants no additional access.
* **Composition.** Use Rex Sessions, tabs, Blocks, pickers and activity
  indicators directly. Let the Rex integration map a Thread to a tab.
  Closing the tab detaches the view and leaves the Thread running. Other
  clients can choose their own navigation, input and rendering.

## Examples

* An iPad Coppermind app could use PencilKit for first-class Apple Pencil
  input and save offline. A Rex viewer could display the portable preview.
  Both would use the [same document library](../../coppermind/src/lib.rs)
  and preserve the note ID, cell IDs and editable ink
  ([ADR 0046](0046-devices-save-notes-and-the-dispatcher-keeps-the-library.md)).
* A mobile Weave Agent client could open a Thread first viewed in Rex and
  answer the same pending request. Both clients can use the
  [AG-UI projection](0049-ag-ui.md) for interaction and the native API for
  management. [Pi Durable](0047-native-thread-protocol.md) remains the one
  authority for the journal, queue and approvals.
* A Rex Block and a standalone CLI can follow the same
  [Compute command](0052-compute-and-directories.md) by ID. Either can
  resume a pending [PandoFS transfer](../../pandofs/direct/README.md)
  after reconnecting without running the command again.

## Applying the decision

Ask two questions during design. What changes if the same Rex Block
reaches the service over a different connection? What changes if a native
app uses the same connection? Keep the common behavior in a library or
behind a small typed interface. Use Rex primitives directly for the rest.
We can ship the Rex integration first and add another adapter when a
specific client needs it.

This decision (WVE-377) amends [ADR 0039](0039-weave-returns-to-its-own-apps-and-re-freezes-the-tui.md)
on the preferred surface for new work. Existing apps, pairing and deployed
services keep their current roles. Building either native app is a
separate decision.
