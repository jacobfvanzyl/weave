---
status: accepted
date: 2026-12-21
---

# Name a Computer and choose the files independently

Pi can read and edit files while all Computers are offline. A developer
with a local checkout often needs a different operation. They want to run
a test on another machine, get the results back and keep using the checkout.
Making that checkout a permanent cloud resource adds an upload, a second
history and an ownership decision to a one-off command.

## Decisions

* [Compute](../../compute/README.md) owns named machine registrations,
  admission, the durable command ID, execution receipts, bounded output
  and cancellation. Its TypeScript package has standalone SQLite and
  Cloudflare storage adapters. The Rust CLI and local MCP share a controller.
  The Rust supervisor owns the local process and terminal. A connected
  machine opens an outbound connection to the controller.
* A command can use the Computer's own working directory, a directly
  synchronized folder or a hosted Working Tree. Inspection reports
  capabilities without acquiring the machine. An unsupported choice
  fails before launch. An unresolved start stays unknown until the
  original dispatch can be identified. See [ADR 0050](0050-named-computers.md).
* The [optional adapter](../../pandofs/direct/README.md) asks native
  PandoFS verifiers to synchronize two directories. The supervisor owns
  authorization, path selection, command lifetime and the point at which
  it can declare the writers stopped. PandoFS owns reconciliation, change
  tracking, transfer negotiation, verification, staging and recovery.
  Neither a Project nor a cloud store participates in a direct transfer.
* The source machine resolves `--here` or explicitly enables a directory
  for a local MCP client. The hosted MCP server cannot resolve paths on
  the caller's machine. It keeps the existing scoped publication flow.
  No provider credentials, controller signing keys or bucket grants travel
  inside a command.
* Verify both ends before launch. Synchronize again after all writers
  stop, including after cancellation and nonzero exit. Continuous sync is
  an additional mode for permanent Computers. A file receipt records
  delivery separately from the command's exit. The original command ID
  resumes a pending delivery without re-execution.
* A retaining Computer protects undelivered work. A disposable peer with
  no way to preserve results cannot accept a writable directory. When the
  caller is unavailable, an authorized temporary store can keep a verified
  result against a retained input. It survives losing that peer. Reclaim
  the data after verified application or explicit owner discard. Never
  infer delivery from elapsed time, process exit or a lost reply.
* Weave keeps a library of Working Trees with optional Project groups.
  A name, group, Git branch, Thread or Computer can change without
  changing the tree ID, granting access or deleting the files. A fork
  creates a new identity from a pinned revision. A new Thread with no
  selection reserves its own ID and materializes the tree only for a
  file write. Selection changes leave earlier approvals on their original
  target. Older `project` fields continue to address individual trees.
* **Make available in Weave** publishes a reviewed snapshot. Offer
  grouping and ongoing folder sync independently. Pi can then continue
  from a paired device without access to the original Computer. Keep
  the live publisher and separate archive barrier from
  [ADR 0051](0051-live-working-tree.md).

## Consequences

The same command engine serves standalone callers and Weave. Each
installation keeps its own registrations, history and trust decisions.
Weave continues to own pairing, grants, approvals, Thread selection and
the library. File transfers have a second journal, independent of the Pi
conversation journal. Neither closing a viewer nor detaching a Computer
can discard a pending return.

Commands on a personal machine run under its OS account. Isolating
folders protects against accidental mixing of outputs. Treat commands
as trusted code. The assigned Sprite adapter needs a separately protected
verifier and a cold-stop barrier for writes. The Boat adapter exposes
only the detached command capabilities verified with fixtures.
Temporary retention quotas and automatic expiry are outside this decision.

WVE-373 covers the composition in Weave and the
[local command measurements](../research/2026-12-21-direct-compute.md).
WVE-374 covers the native
PandoFS engine and its [placement measurements](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/research/attachment-runtime.md).
