# PandoFS Working Trees (WVE-293 and WVE-322)

The Rust adapter and TypeScript client resolve the same
[PandoFS commit](https://github.com/jacobfvanzyl/pandofs/tree/4803f8078c627e31f084166a0c05a96ed03095e6).
The [personal deployment](../cloud/README.md) uses PandoFS's private
service with a durable SQLite store per Working Tree and a dedicated
R2 binding for archived history. The service can read every version.
Client-side encryption and key recovery remain separate in WVE-328.

For a local directory or a connected Computer, see
[Run a command with a directory](direct/README.md). The standalone
Compute adapter uses the native verifier from this same pin. It can
synchronize two ordinary folders without creating a hosted Working Tree.
The adapter also supports an existing hosted tree at an exact revision.

[Mac folder sync](../cloud/README.md#sync-a-mac-folder) also uses this pin.
The separate [sync engine](src/bin/weave-sync-engine.rs) owns reconciliation
and its private sibling journal. The [paired client](../host-client/src/project/sync.rs)
owns consent, device proofs, Git exclusions, scheduling and remote calls.
The engine receives paths and file data through pipes, without device
credentials or bucket access. Update the two Mac tools together.

The reusable Computer uses [incremental transfer](../durable/cloud/replica/transfer.ts)
and the [owner importer](../cloud/README.md#owner-import-into-the-original-working-tree). Only the
private Tree object can resolve metadata, range reads and staged writes.
A stage is scoped to the personal installation and exact approved base.
Keep `personal-working-v1` stable while any import, publication or recovery
is outstanding. The independent reader must understand the incremental
format before the first new publication.

`pandofs/build --production` also builds the owner-side [history
verifier](cloud/audit.ts) against this same pin. The protected archive
endpoint serves conditional ranges, so the verifier can check the whole
history across many Worker requests. The R2 binding stays on Cloudflare.

## Live revisions and recovery

The existing [Tree object](cloud/production.ts) opens PandoFS's
`openPrivateWriteback` with its storage, private bucket namespace,
stable tree ID and last independently confirmed revision. All repository
operations use the returned bucket adapter, including genesis. Never
initialize a replacement on a read failure. The [alarm](cloud/archive.ts)
moves up to 32 objects or 16 MiB per step. It paces marker changes and
backs off on failure. A stalled archive can limit new writes without
changing the published head.

At this pin each tree allows up to 32,768 pending objects or 1 GiB of
queued data. Separately, its verified SQLite cache holds up to 8,192
objects or 256 MiB. These are working limits. A large import can require
the archive to make progress before all its pages will fit. Retain the
original request, receipts and files to resume. Keep the live state
alongside R2 and use the [archive commands](../cloud/README.md#live-revisions-and-the-r2-archive)
before backup or a change of writer.

## Packed worktree transfers

Install the matching Worker and recovery tools first. The new Worker
can serve existing clients and retained revisions. After a packed commit,
older Workers and offline readers cannot open the upgraded repository.
Include `private-v3-pack-*`, `private-v3-index-*` and `private-v3-receipt-*`
in backups alongside all earlier keys, including interrupted uploads.
The archive endpoint checks exact key formats and an 8 MiB object bound.

On a [worktree run](../durable/mcp/files.md#run-from-a-local-git-worktree)
the helper negotiates support at open. With direct uploads it keeps up to
six independent pages in flight and can replace any page as soon as its
receipt arrives. Each carries at most 512 changes, 4 MiB of file data and
128 KiB of UTF-8 paths. A seal combines up to 128 ordered pack receipts.
A large initial checkout can use this path for up to 16,384 files and
8,192 directories subject to the [other packing bounds](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/storage/private-packed.md#limits-and-recovery).
Small edits and selections outside those bounds use incremental staging.
Only the conditional commit advances the public revision.

The Dispatcher advertises `Weave-Transfer: binary-v1`. A binary page
uses `application/vnd.weave.page-v1` and starts with a big-endian 32-bit
byte count followed by at most 1 MiB of UTF-8 JSON. The header contains
the codec (`raw` or `zlib`) and the original page with each file body
replaced by its SHA-256 and length. The payload concatenates each distinct
range once in first-use order. Receivers verify the ranges and enforce the
4 MiB logical limit even with repeated ranges or compression. Device
signatures cover the transmitted bytes. Earlier clients keep using JSON.

For a trusted Git transfer, `features.upload: 1` at open enables
`application/vnd.weave.upload-v1`. The helper uses the same URL and proof,
plus a short-lived `Weave-Upload` header from the Dispatcher. The lease binds
the origin, grant version, request, run mode, Project, base and operation.
It permits staging bytes and references only. The helper renews the lease
within the original authorization. Never log the header or proof. A denied
lease stops the transfer.

The engine advertises binary framing separately. It writes length-prefixed
metadata and raw bytes to the supervising process. Only the supervisor
holds credentials. The HTTP frame has a 32-bit big-endian metadata length,
up to 2 MiB of UTF-8 JSON and up to 4 MiB of raw or zlib-compressed bodies.
The Tree checks the operation, paths, lengths, hashes and compression bounds
before accepting each page. It admits three simultaneous readers and queues
up to twelve streams. The Dispatcher records each unique acknowledgement
without forwarding file bytes through Compute. Unlinking blocks fresh leases
and receipt delivery, and fences outstanding leases on the affected Trees.
Earlier components negotiate the previous transfer protocol.

When the pinned base already contains a matching file, the helper can
name a source path and size instead of sending bytes. Verify that source
within this Project at the exact revision, including for split files.
No global hash lookup is exposed. A clean engine inventory can supply
the next local baseline. The supervisor still checks the Git worktree,
index, branch and private paths. Older engines and oversized inventories
use a fresh verified scan.

The native engine saves receipts in the private sibling. For on-demand
Git runs it also tracks ordinary local file changes there. Upload-only
publication can use the engine for offline capture, in a separate private
directory under the client ledger. Without a compatible engine it uses
the original full scanner. The capability probe receives no checkout path
or credential. After an engine starts an operation, errors stop the operation.

The [helper](../host-client/src/project/sync/tracking.rs) pins each
successful cache digest separately from the cache. Reuse requires a
matching binding, policy, local exclusions and PandoFS proof. Missing,
outdated or corrupted hints require fresh verification. Unsafe state paths
and contradictory evidence block the run. An ordinary supported local
disk, reliable change times and no surviving shared writable mappings
are required. See [full scans and progress](../durable/mcp/files.md#run-from-a-local-git-worktree).
Never copy these caches into a Project or between checkouts.

After interruption both modes check uncertain packs against the original
base, operation, page index and content before sending missing bytes. Keep the
same helper state and resume the same request. Receipts can arrive out of
order, including parts of split files. The supervisor checks the Git
selection before sending and checks the complete selection before publication.
Sealing verifies the ordered receipts and returns a private staged root.
On a synced run the engine compares that root with its capture. For an
upload-only publication the matching helper and engine project the selected
files together with retained remote-only files and check the same root.
An older engine or standalone CLI keeps the existing upload-only receipt
and selection checks. Install both current binaries for the independent
root check. The conditional commit rechecks the grant and base. An uncertain
commit uses the original operation, stage token and publication proof.

The local Rust attachment and S3 development endpoint below still require
`--unencrypted-dev` and synthetic files. They have no credentials for
the personal deployment. Pi keeps its existing `weave_shell` interface.

## Run the integration tests

From the Weave root, with the normal Rust and durable development tools,
Node 24, Bun, Git, jq and SSH access to the private PandoFS repository:

```sh
npm ci --prefix compute --ignore-scripts
npm ci --prefix durable
cargo build -p weave-host
pandofs/build --test
```

The separate Cargo workspace keeps the private dependency out of default
builds. The script resolves the SDK, service and native tools from the same
locked checkout. The regular build includes the trusted Rust helpers, scoped Bun service
and Node library. Tests start a loopback development service and a private
Host in temporary directories. No installed daemon,
cloud account or personal project is needed.

## Cloud storage rehearsal (WVE-343)

The cloud target is a private R2 repository with scoped Working Tree access
available when all Computers are offline. Run the local rehearsal with the
locked native verifier from the test build above.

```sh
pandofs/build --cloud
WEAVE_TEST_PANDOFS="$PWD/pandofs/target/debug/pandofs" npm run test:cloud --prefix durable
```

This optional bundle requires a loopback public origin, the explicit
`synthetic-r2-unencrypted-v1` profile, a fresh Miniflare R2 bucket and a
single SQLite-backed Tree object named `sample`. Only the Tree reads or
writes bucket contents. A personal Thread gets a scoped TreeClient. Its numeric
revision is a position in accepted history. A child receives no inherited
grant. There is no public object, checkout or publication route.

The Tree serializes operations, stores immutable PFS1 objects and operation
pins, records a proposed successor in SQLite and conditionally replaces
`pfs-current-v1`. A restart can recover that successor even when the reply
was lost. A missing or unexpected head after initialization blocks access.
Preserve the SQLite state and bucket together. The Rust CLI verifies the
exported chain and all retained snapshots in the integration test.

For a deliberately small fixture, the service scans the whole snapshot.
It accepts up to 64 regular files, 256 KiB each and 1 MiB total. It excludes
private and generated paths, links, case aliases and file/directory
collisions. It models directories by their files. Glob supports `*`, `**`
and `?`. Conflicting publication keeps the original edits for reconciliation.
Staging has one writer of the current reference and no automatic merge.

**Never connect this profile to a remote bucket or use personal data.**
The rehearsal's SQLite history and development marker cannot initialize a
private repository. Use `pandofs/build --production` for the personal
Worker. The local S3 supervisor's endpoint restrictions remain in force.

## Storage and coordination

The [storage investigation](../docs/research/2026-12-15-working-tree-storage-and-sync.md)
compares the synchronization, staging and conflict behavior of existing
tools. We use PandoFS native watchers and reconciliation. A Mutagen session
needs a live peer with a filesystem. It cannot establish that the object
store accepted a specific revision or that an offline Computer applied it.
The immutable snapshots and content-based reuse resemble restic. PandoFS
currently stores one object per distinct file payload. Changing a large
file uploads its new contents in full. Unchanged files are reused, including
after a rename. Evaluate chunking against large-file workloads before
changing that storage format.

PandoFS uses a conditional update of one repository reference to accept
a proposal. This also publishes a Project registration and its initial
tree together. A per-tree Durable Object could serialize competing writers
and fan out notifications, but would still need a way to coordinate
multi-tree proposals and recover lost receipts. The current development
store shares one publication point across trees. Concurrent submissions
can require a retry. Pi and Computer supervisors use their scoped API and
replica interfaces without depending on a coordinator's placement.

## One shared development repository

Every owner uses the same `repository` option. A canonical absolute path
opens a local development store. For an isolated S3 emulator, pass
`{ moto: "127.0.0.1:PORT", bucket: "weave-shared" }` with the actual port
of the pre-created fixture. This transport has fixed test credentials.
It rejects cloud endpoints. Each Computer binds its local database to
its descriptor, so keep the loopback address and bucket stable there.
The development store has no authenticated repository identity. Only use
trusted loopback endpoints with synthetic data.

PandoFS verifies content-addressed objects, pins an operation and advances
one repository pointer with a conditional PUT. All clients use that same
publication history. Uploaded objects or a pin alone do not imply an
accepted revision. An acknowledgement can be lost even when the new
revision is already reachable. Recover by operation and exact proposal.
A disconnected Computer can hold a later local checkpoint. Its application
cursor and publication receipt answer different questions.

After `pandofs/build --test`, run the optional S3 test with
`uv run --script pandofs/shared.py`. Add
`--homelab-replica /absolute/path/to/linux/weave-replica` to include the
homelab. Build the helper and its sibling `weave-import` from this
Cargo lockfile for Linux x86_64 and keep them together. The Linux fixture
needs Python 3, Node 24 and Git.
The fixture uses an in-memory Moto server, a temporary loopback SSH
forward and a private directory on Linux. It tests a failed transfer, a
lost conditional write reply, offline edits, restart, conflicting bases,
a fresh restore and reuse of unchanged data. A sessionless native Pi
Thread uses a synthetic model to make an approved edit while the Mac
is offline. The same Thread later opens with a fixture Session and
explicit compute policy. Only shell approval starts the real local
Host helper with a disposable checkout. The command exits 7, Pi reads
its published file, and both machines confirm the exact revision.
Each Computer keeps its own synthetic Git configuration, environment
and caches. The test checks every bucket object for private markers,
including objects unreachable from the final revision. Stopping the fixture
discards the bucket. This verifies recovery while the bucket survives.

## Importing a Working Tree

[TreeCatalog](catalog.ts) is a TypeScript library for the trusted supervisor.
Use one private SQLite database per authority. The
caller authorizes the Project and supplies its stable ID. Never give the
model the catalog, helper, credentials or a repository path.

The first import is the shared default. Further imports explicitly use
`role: "alternative"`. Only a published tree can be selected. Passing a
tree from another Project or an unknown ID fails. PandoFS owns current and historical
content. SQLite holds local import intent and a cache of accepted registrations.

A new authority with the same repository and a trusted Project ID calls
`await catalog.refresh(project)` before `select(project)`. The two-machine
test starts Linux with that ID alone. The Linux owner discovers the tree from the repository without receiving a
source path, catalog database or grant from the Mac. Each accepted creation includes the
Working Tree and a private, immutable registration in one PandoFS proposal.
The registration contains the Project ID, role, tree ID and sanitized
provenance. Neither Pi grants nor Computer directories include this tree.
Recovery verifies both revisions against the same creation receipt.
Subsequent refreshes require continuity from the last observed repository
state. A new owner has no independent lower bound for rollback detection.

The Project's default slot is create-only. When two catalogs race, refresh
the loser. `superseded(project)` shows the rejected ID and the accepted
default. The losing checkpoint stays in storage. Review the original source again to create an alternative. Never reinterpret a default approval. Keep the
private database until all local approvals have settled. An empty database
can recover accepted registrations, but cannot infer consent to publish a
pending import. Use fresh fixtures for this format. There is no migration
from preview databases that predate atomic registration.

```ts
const catalog = new TreeCatalog(db, {
  mode: "--unencrypted-dev", repository, binary: absoluteImportHelperPath
});
const review = await catalog.preview({
  project, role: "default", source: { kind: "checkout", directory, include: ["notes.txt"] }
});
// Present the source, provenance, files, omissions and deletions to the owner.
// Only continue on approval of this exact preview.
await catalog.approve(project, review.tree, review.approval);
await catalog.publish(project, review.tree);
const { tree } = catalog.select(project);
```

- `folder` uses an absolute directory and optional top-level request field
  `exclude` for exact relative paths. Common private files and generated
  directories are omitted. Review the selection. Name rules cannot find
  every credential.
- [Reserved names](paths.json) apply to imports, the Git base archive,
  grants, direct SDK requests and writable replicas. The authority uses
  the same Unicode case folding as PandoFS for these ASCII names. It
  checks every component, including both paths of a rename. A protected name
  such as `.env` returns `forbidden` even when absent. Files such as
  `.gitignore` are ordinary project data. A generated directory name
  alone does not make a tracked source file disposable.
- `checkout` uses the current files at a Git root. It keeps tracked edits,
  executable bits, portable relative links and explicitly included untracked
  files, including selected ignored files. It leaves the index, refs and
  source alone. Only the final working bytes are imported. Separate staged
  versions, submodules and conflicted indexes are outside this slice.
- `git` takes `repository` (absolute local path or credential-free HTTPS)
  and `ref` (for example `refs/heads/main`). Each inspection fetches the
  selected ref into a fresh temporary directory. A changed commit invalidates
  approval even with identical content. Git metadata stays out of the tree.
  The catalog keeps the commit, ref and a sanitized network origin when
  available. The selected Git base is separate from file synchronization.

Approval checks the preview again, reserves the default slot if needed and
asks PandoFS to pin the verified snapshot. After interruption, reopen the
same catalog and retry `publish(project, tree)` for IDs from
`pending(project)`. A matching pin or receipt lets this finish even if the
source is gone. Until a pin exists, retry `approve` with the original review
and unchanged source. If that is impossible, preserve the source and review
a new import. `discard(project, tree)` can abandon a preview or incomplete
upload before the proposal is recorded. It never deletes source files or
PandoFS data. See [recovery tests](catalog.test.ts).

### Git recovery and ownership

Inspect `review.git` as well as the working files. A shallow archive includes
the selected commit, its message and authorship, any selected annotated tag,
all of the commit's trees and the listed base blobs. Those blobs can differ
from the working bytes, including files deleted locally. The approval covers
both snapshots. A changed tag alone requires a new review. Object selection
does not walk parents or copy unrelated refs, staged-only blobs, reflogs,
hooks or repository configuration. The archive lives in the private import
record and never appears in a replica or a Pi grant.

If a base path is protected or excluded, the review reports `kind: "omitted"`
with every affected path. Only the selected working files and provenance
can be imported in that case. A complete Git object graph would otherwise
restore the omitted content. Inspect the whole selection for sensitive
material before approval. Filename rules cannot guarantee secret detection.

The owner can call
`catalog.restoreCheckout(project, tree, revisionHash, privateDirectory)`.
Choose a physical mode-0700 parent outside all synchronized directories.
Recovery creates a new independent checkout, verifies the selected Git
objects with `git fsck`, and builds the index from the original commit.
The requested PandoFS revision supplies the working bytes. Dirty edits,
deletions and selected untracked files remain visible in `git status`.
A branch ref restores its name. A tag or commit restores detached HEAD.
`refs/weave/import` always retains the original target. Recovery configures
no remote or credentials. The parent history is unavailable offline.

Ordinary saves publish PandoFS revisions without making Git commits.
Recovered checkouts are independent exports. Their stages, commits,
branch switches, rebases and pushes have no automatic effect on Weave.
Multi-Computer Git mutations remain disabled. Enabling them requires a
designated Git writer with an exclusive, fenced lease on the chosen ref.
It must bind staging to reviewed paths and an exact revision, check the
index and expected ref before committing, and publish resulting files
against that same base. Switching branches or rebasing must first preserve
dirty work and stop other writers. Push requires its own authorization
for the remote, destination ref and expected remote object. An uncertain
push must be reconciled with the remote before retry. A live `.git`
directory stays on the Computer. A local Git operation can still change
ordinary files, and the watcher will see those changes as ordinary saves.

## Native Pi file tools

Use [nativeFiles](files.ts) in the local Thread's service factory. Keep
the scoped clients and grant map private to that Thread. A detached
Thread can use `thread.grantTree(tree)` after the owner authorizes the tree.

```ts
const grants = new Map<string, FileGrant>();
grants.set(tree, { id: grantVersion, files: new WorkingTree(client, db), writable: true });
const services = () => ({
  session: (id: string) => sessions.get(id) ?? null,
  files: nativeFiles(id => grants.get(id)),
});
```

Use a non-secret version ID for each immutable grant and change it when
scope or permissions change. Reopen the same revision index on restart.
The service checks the original grant on each call. PandoFS enforces the
client's tree, prefix, permissions and expiry. All paths are relative to
the selected Session directory or the root for an explicit tree.
No shell, Host, replica or lease is required.

| Pi tools | Behavior |
| --- | --- |
| `weave_list`, `weave_stat`, `weave_glob`, `weave_search` | Inspect an immutable revision. Search returns literal matches with byte offsets. |
| `weave_read` | Read up to 32 KiB of UTF-8. Continue at the exclusive end offset with the same revision. |
| `weave_history`, `weave_diff` | Inspect a path over 24 revisions at a time. Pass `earlier` as the next `revision`. Compare text files up to 256 KiB with `from` or show the latest change in the window. |
| `weave_checkpoint` | Return the current durable revision. No extra snapshot or Git commit is needed. |
| `weave_edit`, `weave_patch` | Create or replace a file, or replace one unique text match. Insert up to 256 KiB into a file of up to 8 MiB. |
| `weave_rename`, `weave_delete` | Move without overwriting, or remove a file, link or empty directory. |
| `weave_restore` | Copy one regular file's earlier contents into a new revision. The parent must exist. The 256 KiB replacement limit applies. This does not restore metadata or roll back other paths. |

Every mutation needs approval. Pi checks `expectedRevision` or the last
observed revision for that tree when available, then binds the operation
to the precise PandoFS revision before asking. A concurrent save invalidates
a stale write. A move leaves the approved target unchanged. After a lost
reply, PandoFS can return the original receipt for the same operation key,
base and bytes. An uncertain outcome stops automatic retries. The
[integration tests](catalog.test.ts) exercise these paths with a local Pi
Thread and synthetic data.

### Grant lifecycle and refresh

The trusted owner starts one loopback service per repository. It selects a
published tree in the named Project before issuing each grant. Administration
uses private pipes. Only the scoped client belongs on the file tool path.

```ts
const server = catalog.serve(absoluteTreeBackendPath);
const grant = await server.issue(project, tree, {
  prefix: "src", writable: false, expiresAt: Date.now() + 60_000
});
const files = new WorkingTree(grant.client, db);
const cursor = await files.head();
const changes = await files.changes(cursor, 5000, signal);
await grant.revoke();
await server.close();
```

Keep the last delivered position. Reissue `changes` after a timeout or
disconnect. Pass zero to replay from the beginning. Drain pages while
`more` is true. Positions map to immutable hashes in the private database.
A fresh client can use `position(savedHash)` to reestablish its cursor or
`head()` for the latest unconflicted revision. A grant revocation waits for
already admitted publications. On authority failure, require a new grant
and reconcile any uncertain mutation by its original operation ID.

## Temporary copies and whole-tree restoration

Temporary ownership and synchronization direction are separate choices.
An operation or Session can borrow a point-in-time copy. A temporary
publishing job instead uses the reserved command path below.

```ts
const copies = catalog.copies(privateDirectory, { kind: "operation", id: operation });
const copy = await copies.create({
  project, tree, revision, access: "overlay", seconds: 600
});
const status = await copies.inspect(copy.id);
await copies.release(copy.id);
```

Use `access: "read-only"` for a sealed pin and `"overlay"` for a writable
scratch copy restored from the same verified pin. This implementation
makes a full local copy. Neither follows later saves or has any publication
path. The owner checks the replica ID, revision, device and inode on reuse.
Use a dedicated physical directory with mode 0700, outside all attachments.
An optional deadline expires the pin at Unix wall-clock time. An owner can
still change file permissions. This is an editing safeguard, not a sandbox.

Reopen the catalog and use the same owner and parent to `list()`, inspect
or release pins, including offline. A lost creation receipt leaves an
incomplete entry. Preserve both the state and contents for inspection.
Release and expiry never remove files, terminate processes or publish
overlay edits. Dispose of scratch files explicitly after all users stop.

A trusted owner can restore the entire tree with
`catalog.restoreRevision({ project, tree, source, expected, operation })`.
Pass exact revision hashes and a stable operation ID. The new revision has
`expected` as its parent. Stale writes, cross-tree restores and conflicted
sources fail. Retrying the same request returns the original receipt even
after later saves. This operation is unavailable to scoped Pi file grants.

## Permanent Computer directories

[PermanentAttachments](attachments.ts) is the trusted local supervisor for
ordinary editing. Give it a private directory (mode 0700), the canonical
repository descriptor and the absolute path to `weave-replica`. Supply
an owner-authorized tree from the catalog. Keep the repository, supervisor
database and all replicas separate.

```ts
const attachments = new PermanentAttachments({
  mode: "--unencrypted-dev", privateDirectory, repository, binary: replicaHelper
});
const copy = await attachments.attach(tree, newAbsoluteDirectory);
// The supervisor continues to watch without a Session, Thread or Host.
const current = await attachments.inspect(copy.id);
// At supervisor shutdown, keep both the directory and its watch intent.
await attachments.close();
```

The new directory must be absent under a physical parent. The hidden
`.weave-<id>` sibling holds PandoFS state, cached objects, displaced files
and unpublished changes. Keep both directories. Use one supervisor per
Computer and reopen its database on startup. It resumes watched replicas
by identity, including while offline. Closing the supervisor stops its
workers. Changes made while stopped are scanned on restart.

### Which files stay local

Use only synthetic files. [The shared rules](paths.json) use the
[PandoFS local path policy](https://linear.app/jacobfvanzyl/issue/WVE-330)
to keep Git metadata, environment files, machine settings and common build
caches local in both ordinary and command directories. The trusted helper derives exceptions
from the original approved tree, even on a fresh Computer. A tracked
`src/dist` directory can still receive new shared files. Private names
such as `src/dist/.env` remain private. A file named `build` is ordinary
project data. The file authority also checks the complete staged manifest
before accepting an edit, including the effect of renaming a parent.

PandoFS records the rules in the private replica journal. Every scan and
publication uses them, including offline saves, watch recovery and the
last checkpoint on cancellation. A private-only edit creates no shared
revision. Keep both paths of a legacy unfiltered attachment and review
its pending work separately. The new supervisor refuses to publish it.

The Git index, explicit import omissions and untracked-file selection
govern initial import. Neither these choices nor `.gitignore` create
persistent deny rules. An otherwise ordinary file written later is
eligible for publication. A name filter cannot detect private data in a shared
file, a hard link under another name or a copied credential. Local-only
files have no shared backup. Never use real credentials in this preview.

### Progress and recovery

- `list()` returns saved identities, watch intent, worker state and the
  last report, if any. `inspect(id)` rescans local state. `published` is the
  last known upstream head, `base` the common revision, and `applied` the
  verified revision on disk. Check `dirty`, `pending`, `failed` and
  `conflict` before assuming the copy is current. IDs are PandoFS revision
  hashes. Use `WorkingTree.position` to look up a Weave revision number.
- `pause(id)` and `resume(id)` persist the desired watch state. `sync(id)`
  runs one pass even when paused. The native watcher uses FSEvents or
  inotify, polls for remote changes and rescans periodically. Offline
  checkpoints remain local until the authority accepts them.
- Before a coordinated local write, use
  `await attachments.waitApplied(id, revision, timeoutMs, signal)`.
  The last two arguments are optional. It checks an exact clean revision
  under the replica lock. Seeing the file appear or observing a later
  revision is insufficient. Another writer can change it after the check.
  The wait allows concurrent sync, stops on cancellation or supervisor
  close, and times out after 10 seconds by default (maximum 60 seconds).
- When `failed` is true, `blocked` can identify a local path conflict.
  The private supervisor reports a relative `path` and one of four kinds.
  `ancestor` means a parent would disappear and `occupied` means a local
  entry blocks an incoming name. Preserve or relocate that entry safely
  before retrying `sync(id)`. For `restricted` or `spelling`, fix the
  incoming name or use a distinct intermediate name on the originating
  replica. No detach is allowed until the revision is verified. These
  diagnostics stay on the affected Computer. Pi never receives them.
- PandoFS merges independent saves. On conflict, use
  `review(id, status.published)` to inspect the ambiguous paths and three
  snapshot identities. After explicit review, call
  `resolve(id, review.revision, take)` with `"local"` or `"remote"` for
  **all** ambiguities. Local is
  the replica that submitted the conflict. Remote is the previously
  published version. Both choices keep disjoint edits. A stale review
  fails. Resync paused copies explicitly after resolution.
- For recovery without an active attachment, the Project owner can
  call `catalog.refresh(project)`, select the tree and use
  `const conflicts = catalog.conflicts(project, tree)`. `review()` returns
  the open conflict or `null`. Read a regular file from any of its three
  snapshots with `read(revision, "base" | "local" | "remote", path, offset, length)`
  in chunks of at most 256 KiB. The result contains verified bytes and the
  total size. Missing entries represent deletions, never empty files.
  `resolve(revision, take)` applies the owner's choice to this exact
  conflict. If its reply is lost, `(await conflicts.review(revision)).resolution`
  gives the chosen side and accepted revision
  even after later saves. The earlier variants remain readable. These are
  owner operations, unavailable to Pi's scoped file clients.
- Stop editors before `detach(id)`. It pauses the watch, syncs final
  edits and requires verified detachment. On failure retain both directories
  for inspection or retry. No operation removes either directory. A lost
  initial attachment reply leaves a `creating` record for inspection.
  `discard(id)` only clears that record when neither path exists.

A [filtered install](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/storage/replicas.md#keeping-selected-entries-local)
keeps common directories in place and moves changed entries atomically,
one at a time. A reader can observe a partial update before verification.
After a crash, PandoFS checks both sides of every move before continuing.
A late edit to a displaced file can stop recovery. Pause the worker and
preserve both directories for inspection. Reopen paths after updates.
Use a separate replica with a writer reservation for commands. The
supervisor runs while its owner is open. No background service is installed.

## Command replicas

See [the fixture](test.ts) for a complete example.

1. Give `WorkingTree` a scoped `TreeClient` and private SQLite database.
   Use one database per authority. The adapter indexes accepted revisions
   in order, starting at 1, so existing numeric approvals resolve to exact
   PandoFS IDs. Use `head()`, `read(position, path)` and
   `edit(position, path, bytes, operation)` without a Computer. The grant
   needs history and stat access in addition to the requested operations.
   Reads verify up to 8 MiB. Replacement patches accept up to 256 KiB.
   Retry an edit with the original operation, position and bytes.
2. Only when compute is needed, have one trusted supervisor on the target
   machine call `PandoReplica.attach(config)`. Use the same repository
   the service uses, an absolute helper path and a fresh private state
   path. PandoFS creates a sibling named `work`. Keep the store, SQLite
   database and Host state outside it. Persist `attachment` before launch.
   Serve its directory with `weave-compute-host`. Pass the replica,
   connector, [resolved Environment plan](../protocol/compute/environments.md),
   matching placement and database to `HostProvider`. Resolve the plan
   before command approval. Setup runs in a private directory outside
   the attachment, before acquiring a writer. Do not run an
   independent watcher, sync or second supervisor against this attachment.
3. Pass the provider to `commands`. The provider reconciles local edits
   and checks the approved revision again before launch. A local save or
   remote advance can require fresh approval. The supervisor persists a
   writer reservation before dispatch. The Host checks the directory's
   device and inode. Its private home and XDG cache survive between commands.
4. Use `provider.checkpoint(handle)` for outgoing changes during a run.
   On the default exclusive path, incoming changes wait until the process group exits, including on
   cancellation or a nonzero exit. Final publication captures edits,
   reconciles the queue and checks the publication receipt. A permanent
   attachment stays available. A disposable attachment uses the same
   writable reservation for one job and requires verified detachment
   before disposal. Weave never automatically deletes its files.
5. After a supervisor restart, reopen the same database, Host and
   `new PandoReplica(config, savedAttachment)`. Reconcile by operation key
   and retry publication only. Preserve the directory, journal and receipts
   if the store is offline, a conflict remains or evidence is missing.
   A lost launch or detach acknowledgement without proof requires manual
   reconciliation. Never infer success from a path or rerun a command.

PandoFS keeps the live writer reservation in its replica journal, including
over restart. Weave retains one release receipt in the private state
directory. It binds the writer to the final pending operation and root
before releasing the reservation. Verify pending publication against
PandoFS and retain the returned revision for lost replies. Never adopt a
different writer's queue or publish subsequent local changes under the
earlier command. As with any writable handoff, stop all local writers
before release and keep the directory quiescent through confirmation.
An expired command or disconnected viewer never proves those writers
stopped. These reservations have no automatic expiry. An old reservation
cannot release or publish work after another writer takes its place.

## Shared live Processes

For [shared Processes](../durable/processes/README.md) including Terminals,
pass `lifetime: "permanent", live: true` to `PandoReplica.attach`. Use
the same flags and saved attachment when reopening. Keep the local-only
path policy, private sibling, repository credentials and control state
under one trusted supervisor. Use the Process controller to drive the
provider. Disposable and brokered Git jobs keep exclusive access.

1. The provider acquires one live reservation and saves the writer and
   directory identity with the first execution intent. Each compatible
   sibling shares the writer and has a separate execution receipt.
   Immediately before every launch, verify the exact approved revision and
   directory identity. A later revision requires a new approval. If the
   task requires immutable inputs, use exclusive execution.
2. The supervisor drives live sync while the Process runs, even with no
   viewers. Regular file saves can arrive without displacing the working
   directory. A scoped edit receipt proves publication. Wait for the
   application to reload separately. Readers can see intermediate changes.
   Full scans and retained files cost time and space on large trees.
3. Save the pending operation and root before publication. A conflict,
   local-only collision, displaced edit or unsupported path change blocks
   progress. Preserve the working directory, private sibling and journal.
   Reopen the original reservation and verify its receipts before capture
   or retry. See the [live recovery contract](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/storage/live.md).
4. A non-final exit publishes a checkpoint. After every writer stops,
   the final exit releases the live reservation, reconciles the queue and
   checks publication. A lost reply reuses that receipt. A retained
   attachment can serve future work. Verified detachment is required
   before disposal. No viewer action or timeout releases a writer.

## Boundaries

Both attachment lifetimes currently use a permanent Mac or Linux Host.
Use trusted commands only. Processes can access the account's files.
Jobs must stay in their POSIX process group, or in the Terminal's session
for interactive job control. Commands must not daemonize, export writable
handles or leave mappings with other processes. Exclusive attachments
refuse Terminals.
Managed Docker and Sprites need a trusted replica supervisor outside the
workload and still use simulated attachments. The catalog is opt-in and has no
app, CLI or Dispatcher wiring yet. Encryption remains in WVE-328.
