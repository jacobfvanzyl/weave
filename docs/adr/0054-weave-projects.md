---
status: accepted
date: 2026-12-24
---

# Weave Projects start locally and can span multiple locations

[WVE-379](https://linear.app/jacobfvanzyl/issue/WVE-379) defines the
shared model for new work. A person should be able to start with an empty
folder offline, discuss the Project before choosing a branch, and later
work on the same files from another computer. Once the data has been
replicated, the original computer has no special role.

## Identity and ownership

Build **Weave Projects** as an independently usable library with a CLI. It owns
Project identity, type, Working Tree membership and Placements. Use the
same operations from the Agent TUI, Rex and other clients. Follow
[ADR 0053](0053-rex-and-portable-components.md) for transport and
composition. Local use requires no Rex installation, Agent, Dispatcher,
network connection or hosted account.

* A **Project** has a stable ID, name, type and default Working Tree.
  Even an empty directory starts with a Working Tree.
  PandoFS versions the files locally from the start.
* A **Standard Project** has exactly one Working Tree. Initializing Git
  turns it into a Git Project and preserves the Project and tree IDs,
  PandoFS history and Thread associations.
* A **Git Project** has one repository and one or more Working Trees.
  Only branches selected for work need trees. Each tree keeps its own ID
  through a rename or a change in its Git association. A fork gets a new
  ID and independent history starting at a pinned revision.
* A **Placement** is a Project's persistent presence at a location.
  It carries the shared catalogue and a selection of Working Trees.
  A **Replica** holds one tree's files and synchronization state there.
  Placing a tree elsewhere preserves its ID.

The Project is the unit of organization and placement. The Working Tree
is the unit of synchronization. PandoFS can still manage a standalone
tree, and Compute can run against an ordinary directory without a Project.

## From one location to several

Creating or adopting a directory establishes the first, local Placement.
Keep a portable catalogue with each Placement and use PandoFS to
distribute it. It records the Project ID, name, type and default tree.
It lists each tree's ID, name and any Git branch and base commit, along
with each Placement's ID, location and selection of trees.
Keep absolute paths, credentials,
machine configuration and synchronization progress local. Clients can
combine catalogues discovered through Rex by Project ID. Matching names,
paths or Git remotes alone never establish identity.

Suppose the Mac has the Weave Project with `main` and `agent-tui`.

1. Opening a Rex Block on the Mac from another computer leaves one
   Placement. So does running a command on t3-cloud with a temporary
   [Compute directory attachment](0052-compute-and-directories.md).
2. Placing Weave on t3-cloud creates a second Placement. Select `main`
   and synchronize its approved contents, including eligible uncommitted
   changes. The catalogue also lists `agent-tui`. Its files can be
   materialized later when a source is reachable.
3. Both copies of `main` are writable by default, including offline.
   PandoFS reconciles independent edits against a common base. Preserve
   conflicting variants and surface them for resolution. Never discard
   an unpublished edit because another peer connected later.

Prefer direct peer synchronization over Rex. Peers need overlapping
connectivity or an intermediary that received the changes. An always-on
computer or an explicitly selected hosted PandoFS Placement can provide
that intermediary. Adding a peer does not upload files to a cloud service
or push a Git branch. Only replicated data survives loss of its source.
An unreplicated tree or pending edit can still be lost.

## Git and concurrent editing

Selecting a branch in Weave selects or creates a Working Tree. Leave the
previous tree's dirty files, attached Threads, terminals and processes
in place. Switching the visible tree never retargets running work.

Git owns commits, branches and remotes. Keep `.git` data, indexes, hooks
and credentials local to each location. PandoFS synchronizes eligible
working files independently of staging and committing. Local Git
worktrees are one way to materialize replicas.

Coordinate changes to shared Git history and the tree's base separately
from ordinary saves. Bind a commit to the reviewed files and expected
base, serialize updates to the affected ref and preserve dirty work
before a rewrite. A direct `git switch` in a terminal can replace
hundreds of files at once. Detect a changed checkout or unexpected base
and pause synchronization before propagating those changes. Reconcile
the association and outstanding edits before resuming.

## Threads and access

Show Threads directly under their Project. A design discussion can
start with zero Working Tree attachments, later inspect two branches
and continue after detaching both. The default tree is a convenience
for selection. Project membership, discovery and placement grant no
file or execution access. Existing approvals remain bound to their
original targets.

[Pi Durable](0047-native-thread-protocol.md) keeps one authority for
each Thread, including its journal, queue and approvals. Replicating a
Project does not replicate that authority. A Session arranges views.
It can close without ending a Thread. Compute supplies execution when
needed. Accessing files requires no running command. Agent-specific
Project knowledge is deferred.

## Adoption

This decision revises Project ownership and navigation from
[ADR 0031](0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md)
and the optional grouping model in [ADR 0052](0052-compute-and-directories.md).
It requires no central Project registry. Existing contracts remain in
force until explicitly migrated.

* The Dispatcher still keeps legacy groups, which may be empty. The Host
  catalogue still maps a Project to at most one location per Host.
  Preserve [Thread API](../../protocol/thread/v2.ts) tree IDs and the
  meaning of older fields that name individual trees. The
  [Agent pilot](../../durable/agent/workspace.ts) binds access to a local
  checkout. Its path and grant cannot identify or authorize other replicas.
* [Direct transfers](../../pandofs/direct/README.md) currently reconcile
  a pair of directories. The [hosted service](0051-live-working-tree.md)
  retains a single publication authority per hosted tree and a separate
  archive barrier. Concurrent replica editing preserves those guarantees.
  [Multi-Computer Git mutations](../../pandofs/README.md) remain disabled
  until coordination and checkout-change detection are in place.

Start with local initialization, discovery, inspection and tree selection
through the library and CLI. Exercise those operations from the Agent TUI.
Then specify catalogue conflict recovery, persistent peer synchronization,
Git coordination and optional hosting. The on-disk format, migration
procedure and coordination protocol remain implementation work.
