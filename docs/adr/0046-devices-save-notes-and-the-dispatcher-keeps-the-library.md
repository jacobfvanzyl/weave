---
status: accepted
date: 2026-12-15
---

# Devices save notes and the Dispatcher keeps the library

I can start writing on an unpaired iPad and find the note on my Mac after
sync, even if every Host is offline. Tying the file to a Session would make
capture depend on a directory and the life of its Host. For WVE-295, the
person's devices save edits locally and their Dispatcher stores and indexes
the shared library. This extends [the Dispatcher’s role](0030-the-dispatcher-is-the-hub-hosts-dial-out-to-it-and-devices-reach-every-host-through-it.md)
for a [single person](0035-weave-stays-a-single-user-system-and-hosts-share-only-with-each-other.md).

Each note has a stable identity and one self-contained Coppermind file
(`.cpr`). Page and Canvas show the same cells. A notebook is a Page with
code cells. Handwriting travels with an editable drawing and a portable
rendering. Start with a new encoding and leave earlier files untouched.

On Mac, iPad and iPhone, keep recent and pinned notes available offline.
Fetch others on demand. Preserve unsent edits and the base needed to
reconcile them. Merge changes to different cells automatically. If both
devices changed the same cell differently, show both versions.

## Consequences

- Devices can search the shared library before downloading every file.
  The Dispatcher can read the contents, so its backups include private
  notes. A device's offline collection can be incomplete.
- A [Session](0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md)
  can show a note by ID. Closing the Block or ending the Session leaves
  the note and its pending edits intact.
- Joining as a Host gives no library access. The person chooses what to
  send to a Thread or kernel. [Pi Durable](0047-native-thread-protocol.md)
  owns the Thread and [a Computer](0048-computers-and-execution.md) can
  run a kernel. A note can retain a completed answer without
  storing the conversation or a terminal's scrollback.

The [17 December review](../research/2026-12-17-client-consolidation.md#coppermind)
updates the execution references after ADRs 0047–0049. The Dispatcher
remains the intended device-facing library authority. The storage experiment
uses synthetic documents and leaves the transport and encoding open.

The [implementation plan](../research/file-based-notes-in-weave.md#implementation-plan)
records the proposed encoding, component boundaries and tests. This decision
does not depend on a particular editor, database or transfer encoding.
