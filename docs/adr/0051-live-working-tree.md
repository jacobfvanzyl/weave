---
status: accepted
date: 2026-12-21
---

# Publish Working Tree revisions in durable SQLite and archive them to R2

A client used to wait for object storage to accept each batch of a Git
checkout. Even a retry that reused most of the data had to cross the same
storage boundary. A memory-only head would lose an acknowledged edit on
eviction. WVE-367 and PandoFS WVE-368 separate publication from archiving.

## Decisions

- The existing Tree Durable Object remains the sole writer for its
  Working Tree. The private PandoFS repository uses the object's durable
  SQLite storage. It records immutable bytes, receipts, the live reference
  and ordered work for the archive. The enqueue transaction arms the
  object's alarm. Only a conditional commit can publish a revision.
- PandoFS owns object identities, validation, queue bounds and recovery.
  Weave owns the binding, Project namespace, independent revision pin,
  caller permissions and wakeups. A device, Pi or a linked client uses
  the same live revision. A [named Computer](0050-named-computers.md)
  must still install and verify its approved inputs before execution.
- Preserve the original flat tree and each named Project's existing
  prefix. On adoption check the retained history against the last
  independently confirmed revision. Never invent an empty replacement.
  After adoption, open the live state on restart even if R2 is behind.
- The alarm copies a bounded portion of the queue without holding the
  publication lock. It verifies immutable objects and advances the R2
  reference conditionally, in order. A lost reply requires proof of the
  same write. Only verified cache entries are candidates for eviction.
- A client can read a warm file with a single signed download. Other
  reads can fetch older immutable content from R2. Only the original
  authority can publish. On a cache miss during an outage fail that read.
  When the queue fills, retain all pending work and refuse further staging
  until space is available.
- The helper negotiates binary pages with the Dispatcher. Compress each
  page independently and bind a reused source to a known path, hash and
  size at the authorized base. These are transport choices. The same
  operation, logical contents and revision have the same receipt across
  retries. Files outside the selection stay private.

## Consequences

The archived prefix can lag a successful save. A flush can wait for one
specific revision while edits continue. A complete export also needs
unpublished stages. Pause writers, drain, verify the archive and retain
its exact revision independently. Losing the live store before that point
can lose acknowledged edits. A bucket-only restore cannot prove it is
current without an independent pin.

The R2 binding stays private. PandoFS does not encrypt files on the
client in this profile. The service and bucket operators can read the
contents. Never run a second writer against an adopted archive. A Worker
rollback must preserve the live queue and storage protocol.

See the [operator procedure](../../cloud/README.md#live-revisions-and-the-r2-archive)
and [transfer limits](../../pandofs/README.md#packed-worktree-transfers).
