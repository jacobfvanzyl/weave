# PandoFS Working Trees (WVE-293 and WVE-322)

This opt-in adapter connects the [compute contract](../protocol/compute/README.md)
to PandoFS at `557df69bfe294487ada5100121f2f2c396f946d8`. Use synthetic
fixtures only. This preview requires `--unencrypted-dev`. It does not select
a storage service for installed Weave or change Pi's
`weave_shell` arguments.

## Run the integration tests

From the Weave root, with the normal Rust and durable development tools,
Node 24, Bun, Git, jq and SSH access to the private PandoFS repository:

```sh
npm ci --prefix durable
cargo build -p weave-host
pandofs/build --test
```

The separate Cargo workspace keeps the private dependency out of default
builds. The script resolves the SDK, service and native tools from the same
locked checkout. Without `--test` it builds the trusted
`weave-import` and `weave-replica` helpers and `dist/index.mjs` only. The tests start a loopback development
service and a private Host in temporary directories. No installed daemon,
cloud account or personal project is needed.

## Importing a Working Tree

[TreeCatalog](catalog.ts) is a TypeScript library for the trusted supervisor.
Keep its private SQLite database with its local PandoFS repository. The
caller authorizes the Project and supplies its stable ID. Never give the
model the catalog, helper, credentials or a repository path.

The first import is the shared default. Further imports explicitly use
`role: "alternative"`. Only a published tree can be selected. Passing a
tree from another Project or an unknown ID fails. The catalog records the
initial revision for provenance. PandoFS owns current and historical content.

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
  available. Retaining original Git objects and enabling Git operations
  across machines are follow-up work.

Approval checks the preview again, reserves the default slot if needed and
asks PandoFS to pin the verified snapshot. After interruption, reopen the
same catalog and retry `publish(project, tree)` for IDs from
`pending(project)`. A matching pin or receipt lets this finish even if the
source is gone. Until a pin exists, retry `approve` with the original review
and unchanged source. If that is impossible, preserve the source and review
a new import. `discard(project, tree)` can abandon a preview or incomplete
upload before the proposal is recorded. It never deletes source files or
PandoFS data. See [recovery tests](catalog.test.ts).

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

## Using the adapter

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
   machine call `PandoReplica.attach(config)`. Use the same local repository
   the service uses, an absolute helper path and a fresh private state
   path. PandoFS creates a sibling named `work`. Keep the store, SQLite
   database and Host state outside it. Persist `attachment` before launch.
   Serve its directory with `weave-compute-host`. Pass the replica,
   connector, placement and database to `HostProvider`. Do not run an
   independent watcher, sync or second supervisor against this attachment.
3. Pass the provider to `commands`. The provider reconciles local edits
   and checks the approved revision again before launch. A local save or
   remote advance can require fresh approval. The supervisor persists a
   writer reservation before dispatch. The Host checks the directory's
   device and inode. Its private home and XDG cache survive between commands.
4. Use `provider.checkpoint(handle)` for outgoing changes during a run.
   Incoming changes wait until the process group exits, including on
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

## Boundaries

Both attachment lifetimes currently use a permanent Mac or Linux Host.
Only trusted commands and background jobs that stay in their POSIX process
group are supported. Processes can access the account's files. This is
not isolation for untrusted code or processes that daemonize. Terminals
are refused because the Host cannot prove all writers have stopped.
Managed Docker and Sprites need a trusted replica supervisor outside the
workload and still use simulated attachments. The catalog is opt-in and has no
app, CLI or Dispatcher wiring yet. Encryption remains in WVE-328.
