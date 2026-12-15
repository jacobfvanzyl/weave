# S3, local replicas and the point at which a Sprite can be released

15 December 2026 · WVE-293 exploratory research, with WVE-294 as the consumer.
The design is a proposal. The experiments used temporary files and isolated
profiles on one Mac. They involved no live cloud resources or personal project data.

## Recommendation

Keep an ordinary local directory on each attached computer. Give Weave one
publication authority per Working Tree and put immutable contents and directory
manifests in S3-compatible storage. Use the existing Rust Host as the local
agent. A TypeScript service can coordinate revisions even with every computer
asleep. The [native provider contract](../../durable/native/README.md#file-and-compute-providers)
already separates execution from publication and lets direct file operations
run without a computer.

**Capture edits before reconciliation.** A server that periodically backs up
a shared directory can miss an edit that another replica overwrote between
scans. It can also snapshot half of a multi-file change. Neither a successful
flush nor a quiet directory proves what survived. The service needs the
submitting attachment's base revision and intended changes *before* a
synchronizer resolves disagreements. A separate service per Sprite is optional.

The closest precedent is [Seafile's data model](https://manual.seafile.com/latest/develop/data_model/).
A database points at the latest commit. A commit records a parent and a tree.
File objects reference blocks. Both web edits and sync uploads create revisions.
Its [S3 backend](https://manual.seafile.com/latest/setup/setup_with_s3/) splits
those object classes across buckets. We can borrow the division without
requiring three buckets or Git. [Seafile's conflict copies](https://help.seafile.com/syncing_client/file_conflicts/)
would still need translation into a Weave conflict before running commands.

A useful boundary for a first trial is below. The local transfer helper can
be replaced without changing the receipt or exposing provider details to Pi.

```text
Pi file tools ──────────────┐
Mac files ─── Weave Host ───┼── Tree service ─────── durable head and receipts
Sprite files ─ Weave Host ──┘        │
                           scoped transfers
                                     │
                              S3 content and manifests
```

## What happens to a save

1. The Mac saves a file offline. Its Host retains a local change relative to
   revision 41. Until acknowledged, the UI says **local only**. A local save
   survives closing the app. Losing the only disk at this point can lose it.
2. Pi directly edits another file through the tree service, producing revision
   42 without waking a Sprite. When the Mac reconnects it proposes its changes
   against 41. Weave can accept disjoint paths or identical results. A change
   to a directory's type, a path collision or an edit versus deletion needs a
   comparison that includes the affected subtree. Preserve the base and both
   intentions, including deletion. Initially present divergent edits to one
   file for resolution, even when a later text merger might handle them.
3. Once all referenced objects are durable, the authority atomically records
   the new head, parent and publication receipt. The Mac can now say
   **published at 43**. It need not wait for the homelab. A replacement
   computer can reconstruct 43 without the Mac.
4. A shell call resolves a computer, tree, directory and revision. Reconcile
   pending local changes, verify the materialized contents including removals,
   and check for conflicts. The Host reports **applied 43** for that particular
   attachment incarnation. Revalidate an approved operation's exact target and
   revision at launch. A move keeps its original target. A changed revision
   invalidates the old approval. Reusing a computer name cannot revive a grant.
5. A shared directory can change during execution. Record the starting
   revision and subsequent drift. Offer a pinned checkout for reproducible
   builds. Never infer that a passing test on a changing checkout proves the
   final revision passed. For concurrent local writers, a directory diff alone
   cannot identify which process made each edit.
6. Save exit status and operation ID separately from publication. Capture
   output changes, including those from failed commands. On a lost reply query
   the receipt and retry publication only. If execution itself is uncertain,
   surface that uncertainty. A live process needs incremental checkpoints.
   Before destroying managed compute, stop its writers, drain transfers,
   verify the final state and confirm durable receipt. If upload fails, retain
   the recoverable disk and show **publish pending**. Forced loss before this
   point can destroy unpublished changes. Personal directories stay in place.

A useful test is to change the same file on the offline Mac and an active
Sprite. Both variants must remain retrievable after the Sprite is gone. If
they have been preserved as a durable conflict, the Sprite can be released
while subsequent commands remain blocked on resolution.

## Storage choices

[Amazon S3 provides strong reads and single-key atomic writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html#ConsistencyModel).
There is no multi-key commit. Each file stored under its mutable pathname,
even with object versioning, leaves no single answer to “which files made up
revision 43?” [Event notifications](https://docs.aws.amazon.com/AmazonS3/latest/userguide/EventNotifications.html)
can arrive more than once and late. Use them to trigger a refresh.

* Store immutable file data by content digest and immutable directory manifests
  containing names, types, executable bits, safe relative link targets and
  child digests. Write changed paths up to the root. Use a separate revision
  ID with parent, root, operation key and provenance. A restore creates a new
  revision even when the root repeats. Fork by referencing the same root.
* Prefer a single transactional head and receipt table per tree, for example
  in [SQLite-backed Durable Object storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/).
  Upload and verify the blobs first. Then recheck the base and grants inside
  the transaction. Persist the head and receipt together. No distributed
  transaction is required. A crash between steps leaves unreferenced objects.
  Protect in-flight uploads, retained history, forks, unresolved conflicts and
  offline bases from garbage collection. Reject stale submissions whose base
  can no longer be reconstructed and keep their local work.
* A smaller alternative is a single head object updated with
  [S3 If-Match](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html).
  Include a unique generation and an immutable link to the receipt chain.
  On a failed comparison re-read and reconcile. A timeout can mean the write
  succeeded and a later write overtook it. Search the chain for the operation
  key before retrying. [R2 documents conditional writes too](https://developers.cloudflare.com/r2/api/s3/conditional-operations/).
  Verify this behavior on any other S3-compatible store. Choose one source of
  truth for the head.
* A service can issue short-lived grants to transfer specific objects.
  Verify digests and tree membership server-side. Keep bucket administration,
  credentials and unrelated trees outside the replica. Bind notifications,
  file reads, search and diffs to revisions. If an index lags, read the
  requested revision directly or say it is still indexing.

## Where a synchronization engine fits

| Layout | What can be reused | What can go wrong |
| --- | --- | --- |
| Mutagen session per computer against one shared directory on a persistent server | [Local, SSH and Docker endpoints](https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/url/url.proto), [scanning, staging and differential transfers](https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/endpoint.go), conflict inspection, explicit flush | Independent sessions race on the same hub path. A deletion can disappear before the publisher sees it. The hub needs disk and recoverable session state. |
| Syncthing with a persistent hub peer | [Block exchange, watches and recovery scans](https://docs.syncthing.net/users/syncing.html) across intermittent peers | The [documented filesystems](https://docs.syncthing.net/advanced/folder-filesystem-type.html) provide real directories and a test filesystem. A [relay](https://docs.syncthing.net/users/relaying.html) forwards traffic between online peers. Asynchronous handoff needs a persistent peer. Conflict copies can enter builds. |
| One staging directory per attachment with controlled transfers | Preserve each submitter's base. Compare its outgoing manifest with that base before combining proposals. Stage a replacement snapshot beside the live directory. | Adds storage proportional to active replicas unless using snapshots. Requires capturing deletes and rechecking dirty files locally before applying anything. An unconstrained two-way session can still resolve a conflict first. |
| Weave Host exchanges manifests and missing blobs with the service | Use native watchers, hashes, staging and transfer libraries. One shared protocol for direct tool edits and computer submissions. No permanent central checkout. | We own change detection, reconciliation, safe replacement and recovery. Benchmark this against a stock transfer tool before choosing. |
| [rclone bisync](https://rclone.org/bisync/) with [S3](https://rclone.org/s3/) | Direct access for serialized imports or exports | Per-pair saved listings and locks do not order independent writers. A fresh resync can bring back deleted files. |
| A mounted bucket | [Mountpoint](https://github.com/awslabs/mountpoint-s3/blob/main/doc/SEMANTICS.md) exposes object reads through a filesystem. [S3 Files](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-synchronization.html) provides a managed filesystem and writeback. | Mountpoint rejects renames on general-purpose buckets. S3 Files waits for 60 seconds of inactivity before exporting an edit and favors the bucket on a conflict. Neither provides an offline Mac replica or a tree receipt. |

**The important distinction for a prototype:** use a stock engine to move
bytes into a private staging area. Preserve local intent in the Host before
applying remote writes. One useful first trial is Mutagen in one-way mode
between disposable staging paths. Never point a destructive replica mode at
someone's working directory. Compare against a batched manifest transfer
over HTTPS. If a custom Mutagen endpoint is necessary, its
[Go interface](https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/endpoint.go)
is a source integration that adds a maintained component to our TS/Rust
stack. A native S3 URL is absent from both tested tools.

[Mutagen over SSH](https://mutagen.io/documentation/transports/ssh/) copies
an agent with SCP and runs it over an SSH session. Test that exact sequence
on the selected Sprite generation, then test idle billing, disconnect and
reconnection. Native SSH availability alone does not prove compatibility.
A Rust Host initiating outbound transfers avoids requiring a public SSH
server on the Mac.

## Local conflict tests

Two separate experiments on Apple silicon, macOS 27.2.1, on an external APFS
disk image. Synthetic data only. These cases establish counterexamples to a
readiness check based on tool status alone.

**Mutagen 0.18.1.** Private data directory and daemon. Create two local
`two-way-safe` sessions from one hub to two replicas with
`--no-global-configuration --ignore-vcs`. Flush both, pause one session,
edit both directories, flush the online session, resume and flush the
paused session, then flush the other. Read back all three directories.
[Mutagen's mode semantics](https://mutagen.io/documentation/synchronization/)
explain why an edit can supersede a deletion. [The controller](https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/controller.go#L1311-L1347)
acknowledges a cycle separately from conflict state.

| Simultaneous changes | Observed result |
| --- | --- |
| Different files or identical content | All copies converged. |
| Different lines of a three-line file | Divergent files remained. No line merge. |
| Incompatible replacements of one file | Both variants survived on separate endpoints. These two conflict cases together gave a successful flush and a conflict count of two. |
| Delete versus edit | All three directories contained the edited file. No conflict was reported for the deletion. |
| Rename versus edit at the old path | Both the old path with the edit and the new path with the original content existed everywhere. |
| Mode, link and VCS probes | Executability survived (0755 appeared as 0700). A relative symbolic link survived. The synthetic .git/config was absent from the replica. |

**Syncthing 2.2.0.** Two new profiles, direct TCP on loopback, with discovery,
relays, NAT traversal and usage reporting disabled. Sync five files. Stop
one peer, edit both sides, scan the online side, restart the other, scan
again and check both directories. Disjoint and identical changes converged.
Edits to different lines left the last line changed at the original path
and the first-line variant in a conflict copy. For edit versus delete the
original path was absent and the edit survived in a conflict copy in this
run. Both peers reported idle, zero needed items and
[100% completion](https://docs.syncthing.net/rest/db-completion-get.html).
Each directory contained both conflict copies. This is a valid converged filesystem by
Syncthing's rules. Weave still needs a decision about the intended files.

## Large local tree

Mutagen 0.18.1, same Mac and isolated daemon. Make 1,000 directories
containing 100 unique 1,024-byte files each (97.7 MiB total). Attach one
empty local endpoint. While that runs, use APFS clonefile to pre-populate a
second endpoint from the hub, then create a fresh session for it. No previous
Mutagen index for either. Time each from session creation to the first
observation of “Watching for changes” after scanning. Poll approximately
every two seconds. Both initial flush callers timed out at our 250-second
limit. The daemon continued. The clone took about 11 seconds, excluded below.

| Observation | One local run |
| --- | --- |
| Empty replica ready | about 594 s |
| Pre-populated replica ready | about 290 s |
| File counts and samples | 100,000 files at each of three paths. Verified one predetermined file per directory on each replica, 2,000 samples total. |
| One-file edit visible at hub, five saves | 160, 123, 166, 138, 111 ms |
| Same edit visible at opposite replica, elapsed from original save | 278, 222, 259, 349, 224 ms (median 259 ms) |
| One explicit flush after a new edit, one hop | 8.5 s, hub contents verified |

The five saves replaced one file at the pre-populated endpoint, 400 ms
after observing each prior delivery. Poll contents every 25 ms. No explicit
flush during those saves. The final separate test overwrote that file and
forced a synchronization cycle. [Mutagen requests a full scan on both
endpoints for flush](https://github.com/mutagen-io/mutagen/blob/v0.18.1/pkg/synchronization/controller.go#L950-L965).
A full scan can reuse cached digests. Neither the watch nor the flush
measures S3 durability.

The runs shared an external disk image, CPU and concurrent I/O, including
sample verification during the edits. Treat the times as a local diagnostic.
The initial sessions overlapped and the second was pre-seeded, so the
difference cannot isolate transfer cost. No inference about WAN performance,
real source trees, steady-state reconnects or relative Syncthing speed
follows. The practical question for Weave is whether a Host can verify an
already-applied revision from its local change log without repeating full
scans on the critical path. Keep recovery scans for missed events.

## What else is worth reusing

* [Git trees](https://git-scm.com/book/en/v2/Git-Internals-Git-Objects) and
  [bundles](https://git-scm.com/docs/git-bundle) are good references for
  persistent structure and transferring repository history. A Git import
  should retain a sanitized origin, required objects and refs, a clean base,
  staged and unstaged changes and selected untracked files. Preserve an
  initial staged diff separately so a fresh checkout can recover it. Follow
  [Mutagen's VCS warning](https://mutagen.io/documentation/synchronization/version-control-systems/).
  Do not mirror live indexes, locks, hooks or credentials. Initially serialize
  branch and history operations through a designated Git attachment. Keeping
  every machine's independently edited index in sync is a separate design
  problem. Project exclusions require review, especially ignored files.
* [Jujutsu](https://docs.jj-vcs.dev/latest/working-copy/) models a working copy
  as an evolving commit. [GitButler](https://docs.gitbutler.com/parallel-branches)
  combines branches in one directory. [Pijul](https://pijul.org/) models
  independent changes. Borrow their distinctions between current files,
  patches and history. None requires making every Weave save a user commit.
* [Unison](https://github.com/bcpierce00/unison) is another two-replica
  model for detecting incompatible edits. [JuiceFS](https://juicefs.com/docs/community/architecture/)
  separates metadata and data but its [cache consistency](https://juicefs.com/docs/community/guide/cache/)
  addresses clients of a mounted filesystem. [SSHFS](https://github.com/libfuse/sshfs/blob/master/sshfs.rst)
  requires reopening old handles after reconnect. [ArtifactFS](https://developers.cloudflare.com/artifacts/guides/artifact-fs/)
  is an interesting lazy Git checkout for environments with FUSE. Revisit
  these for large read-mostly trees. An offline writable directory remains
  the baseline.
* [restic](https://restic.readthedocs.io/en/stable/100_references.html)
  and [Kopia](https://kopia.io/docs/advanced/architecture/) demonstrate
  packing multiple small objects and indexing content. Start with a digest
  per small file. Evaluate chunk-level reuse on large changing binaries.
  [Iroh blobs](https://docs.rs/iroh-blobs/latest/iroh_blobs/) can fetch verified
  ranges and sequences. [libp2p](https://docs.libp2p.io/concepts/hole-punching)
  is relevant for direct peer connectivity. Either could accelerate transfers
  later, with S3 still sufficient to restore after loss of every peer.

## Request costs and scaling

For 100,000 distinct 1 KiB files, a naïve import takes 100,000 PUTs and
four empty computers perform 400,000 GETs. Using the published
[Amazon S3 us-east-1 price list](https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonS3/current/us-east-1/index.json)
(`Requests-Tier1` at $0.005 per 1,000 and `Requests-Tier2` at $0.004 per
10,000), this is **$0.50 for import and $0.16 for the four downloads**.
A thousand empty replacements would cost $40 in GETs alone. This is a
request model, excluding manifests, retries, storage, egress, compute and
any sidecar. It is not a cloud measurement.

With exactly 1,000 files per immutable pack, 100 PUTs and 400 whole-pack GETs
would cost $0.00066 for that initial example. Request count drops only if the
reader actually fetches in batches. One range GET per file still incurs
100,000 reads. Rewriting a large pack per keystroke would be wasteful. Try
large bundles for initial checkout and small immutable deltas for warm
replicas. Compare bytes read for sparse access and recovery cost against
individual objects. A fork can initially share all objects. A 10,000-file
refactor still requires representing and reconciling the changed paths.

## What a first prototype must prove

Use the same small workload with two paths. In one, a Rust Host stages
changes and Mutagen carries the staged bytes to a persistent helper. In
the other, the Host transfers missing content directly using scoped HTTPS
requests. Keep the same revision service in both. This isolates the value
of the extra service. The helper has a real disk and operational cost, even
while every Sprite sleeps. Do not assume an inbound SSH connection to a Mac.

1. Import a dirty checkout. Patch a file from a detached Thread with zero
   computers online. Read, search and diff from that revision.
2. Bring an empty Linux Sprite up to that revision, run a command that
   reads the patch and writes output, then drop the publication reply.
   Verify that the client sees the resulting file and the command ran once.
   Repeat for a nonzero exit with changes and an interruption during upload.
3. Keep a Mac offline while the homelab and two Sprites write to one tree.
   Replay the conflict table above. Inject stale grants, a case collision,
   a symlink escaping the root and a changed file during local replacement.
   Require durable recovery of both variants and intentional deletes.
4. Fork from the same root, refactor, compare and merge against a moving
   head. Remove the original replicas and caches, then restore on a fresh
   computer. Check the root digest, modes, deletions and retained history.
5. Measure startup, bytes, files scanned, write-to-visibility and
   write-to-durability separately. Include an empty computer, an unchanged
   reconnect and one changed file. Check sleep and wake on real
   [Sprites](https://docs.fly.io/sprites/sprites-2/overview). Retain the
   extra helper only if it simplifies recovery or materially improves cost
   or time under the same correctness tests.

Three seams in the current implementation need attention for that trial.
[Service.resolve](../../durable/native/types.ts#L62) is synchronous. Binding
a revision from a separate tree authority requires an asynchronous lookup
or a verifiable reservation before approval.
[finish](../../durable/native/tools.ts#L148) advances the minimum revision
only on success. A failed command that published edits needs the same
read-after-write guarantee. Finally the [fixture](../../durable/native/fixture.ts#L137)
merely fails a stale publication. Preserve the proposed changes before
reporting the conflict in a real backend.
