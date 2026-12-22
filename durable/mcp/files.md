# Work on files from T3 Code

[Link your client](README.md#connect-t3-code) once. On a personal link,
call `weave_projects({})`, choose a Working Tree ID, then call
`weave_tree({project})`. Include the same `project` on every file call.
For example, call
`weave_read({project, base: head, path: "README.md"})` with the head you
just read. A second session's selection never changes yours. Conflicts
require a fresh read. File operations do not allocate a Computer.

`weave_tree` reports the live `head` and the last independently confirmed
R2 revision in `archive.archived`. Use the live head to read, edit and run.
An older archive can catch up while the Computer works. The [owner
commands](../../cloud/README.md#live-revisions-and-the-r2-archive) check
or wait for the archive without granting the client bucket access.

Call `weave_computers({})` without arguments. On every `weave_exec`, pass
the same Working Tree ID as `tree` and the reviewed `head.revision` as `revision`.
Weave brings that revision to the Computer before starting the command
in the Working Tree root. Use relative paths. A personal link without
`tree` runs on private Computer storage. `weave_attach` can prepare a
replica in advance but never sets a default for later commands.

The caller's own checkout and a running shell do not receive live file
updates through MCP. Check publication after the command exits, including
on failure. Another Computer can then work from the published revision.

## Run directly from a directory

With [standalone Compute](../../compute/README.md) and the directory adapter
installed on the caller, check `compute list`. From the source directory,
run `compute exec macbook --here -- make test` using a configured name.
The equivalent Weave shortcut is `weave compute exec macbook --here -- make test`.
The local adapter verifies the files on both sides, runs once and syncs
changes back. Check `compute status ID` or `weave compute direct status ID`
for the command result and the separate file receipt. This path uses
the local Compute registration. The hosted OAuth connection grants no
access to the caller's local filesystem or standalone registry.

On a machine with an owner-installed [Compute helper](../../cloud/README.md#link-a-direct-compute-helper),
run `compute --json list` and `compute --json inspect NAME`. The owner can
enable the same registered Computers as `weave_computers({})` through the
trusted link. `local` runs on the caller. Check that the selected name is
available and has `directories: true` and the `files` permission. If the
helper needs initial linking, run the installed
`$HOME/.local/bin/weave-compute-link` on that machine and pass its public
`arguments` to `weave_link_compute` through the existing personal link.
Only accept values from your trusted installation. The helper needs no
owner pairing or Fly token. All clients using that OS account share the
link until the owner narrows or revokes it.

From the root of each checkout, review `git status` including untracked
files, then run `compute exec NAME --here -- make test`. This
includes eligible non-ignored untracked files. Run independent commands
or different checkouts in parallel. A second writer to the same checkout
waits. The Git index stays local. Wait for the file result even on a
nonzero exit or cancellation. Use `compute status ID` and
`compute resume ID` with the local ID for an interrupted delivery. The
hosted command history has its own process ID. Never also submit the
same work through `weave_exec`.

Use `weave trees make-available TREE .` and approve the preview to publish
a snapshot to Weave. The older MCP tool name `weave_projects` and its
`project` argument refer to Working Tree IDs, including ungrouped trees.
Organizing a Project leaves each tree's ID and grant unchanged.

## Run from a local Git worktree using the hosted link

Use this for a build or test on a named Computer when the branch is
checked out beside T3. The local machine needs Git, `weave` and the matching
`weave-sync-engine` in the same bin directory. Use the existing personal
MCP link. Each checkout has its own hosted Working Tree. Linked Git worktrees with
separate roots get distinct Working Trees.

1. At the Git root, run `weave projects run . --origin https://YOUR-WEAVE-ORIGIN`
   using the trusted server origin without `/mcp`. If needed, use
   `$HOME/.local/bin/weave`. Check the selection counts. If the result is
   `pending`, resume the existing request first.
2. Choose an available ID from `weave_computers({})`. Call
   `weave_worktree_run({request, computer: "fly-sprite", command: "make test", name: "Example"})`
   using the **public** request ID. The optional name labels a new Project.
   Keep secrets, URLs with credentials and file contents out of the command.
3. Run `weave projects run . --request REQUEST` at that same Git root.
   This syncs in both directions, runs the authorized command at the exact
   agreed revision and waits for publication. It syncs again even if the
   command exits nonzero. Never submit the command separately to `weave_exec`.
4. Check `info.exitCode`, `info.published` and `applied.revision` separately.
   A `completed` receipt with `sync: "clean"` confirms local application.
   The applied revision can also include later independent edits. Inspect
   `git status --short` and `git diff`. New files appear as untracked.
   Logs include original base64 bytes in `data` and a UTF-8 `text` preview.
   Use the command ID and cursor for more output.

The helper selects the tracked **working bytes**, executable bits and
deletions. It leaves the index, commits, branches and remotes alone. A file
returned by sync participates in later runs even before staging. Other new
untracked files stay private until added to Git. Git exclusions and
[Weave's local-only paths](../../pandofs/paths.json) still apply. Check
tracked files for secrets. Choose a complete checkout without submodules,
selected links, sparse paths or unresolved merges. The Computer works at
the Working Tree root without `.git`. There is no background watcher.

For the next command, stay in the same Git worktree and choose the same
Computer. Prepare a **new** request for that command. Weave finds the
existing Project and reuses the Computer's verified directory. There is
no need to clone or publish again first. Use the original request only to
[resume that command](#resume-the-same-command). A second Git worktree
gets a separate Project, even at the same commit.

The helper walks the selection every time. On supported local disks it
can reuse digests of unchanged, ordinary files. It rechecks the Git index,
file identity, change times and policy. Keep the helper state private. If
the checkout has writable shared mappings, its filesystem clock may have
jumped, or the backing filesystem is uncertain, stop other writers and
set `WEAVE_FULL_SCAN=1` for each `weave projects` invocation. This disables
digest reuse for those invocations. Leave the saved sync state in place.

### Follow a transfer

Both `weave projects run` and `weave projects publish` keep the final
receipt on stdout. Use `--progress json` for a stream of JSON objects on
stderr, or `--progress quiet` to suppress progress. The default is human
readable. For example, from the original Git root after authorization,

```sh
weave projects run . --request "$request" --progress json
```

From any session on the **same trusted link**, call
`weave_worktree_status({request})` with the public request ID. This is a
snapshot. It does not start work, renew access or fetch logs. Check
`updatedAt` for a stalled or interrupted helper. The authorization's
current idle deadline is `expiresAt`. Both timestamps are Unix milliseconds.

Follow `phase` separately from `command.state`. The upload is followed by
publication, installation on the Computer, execution, capture of remote
edits and local reconciliation. Some phases may finish between observations.
`transfer` carries the most recent counters for that transfer. Counts include
acknowledged work recovered on restart. Speed and ETA exclude recovered
bytes. A null value means the total or estimate is unavailable. These
observations can lag and the local helper may disconnect before reporting
application. Use the final local receipt to confirm success.

File and byte totals count logical work. The helper sends a verified
reference when a file at the approved revision supplies the same bytes.
It also compresses suitable pages. A direct upload includes the bytes of
each new file, even when several new files have the same contents.
Multiple uploads can finish out of order. Acknowledged pages remain private
until the helper verifies the complete selection and publishes one revision.
The helper renews its staging access automatically within the authorization.
After an interruption, resume the same request to recover accepted pages.

Local JSON progress includes cumulative `wire` counters for this invocation.
`requestBytes` and `responseBytes` count application bodies, including
metadata. They exclude protocol headers, TLS and transport retries.
When scan measurements are available, `local.hashedFiles` and
`local.hashedBytes` count files and bytes the local scanner read to verify
content. `local.reusedFiles` and `local.reusedBytes` count digest reuse.
All four accumulate over `local.scans` verification passes. A file can
count more than once. These counters exclude any reads to transmit bytes
and the Computer's own checks. They stay on this machine. A publication
preview with `--progress json` reports a single `scan` event on stderr.

### Resume the same command

- Keep the private `.weave-sync-…` sibling and the worktree receipts under
  `$XDG_STATE_HOME/weave/client` (normally `~/.local/state/weave/client`).
  Preserve the original branch and commit until completion. Use the same
  `--request` after interruption, waiting or a timeout. New transfer receipts
  and observations of active execution extend the 15-minute idle deadline.
  If it expires, authorize that same ID, Computer and command again on the
  original link. The helper checks any uncertain batches before resending.
  This recovers the job and never grants a replacement launch.
- A failed command can still sync successfully. The CLI returns 1 for a
  failure or blocked sync, 5 for cancellation, 7 for pending review and
  8 for a wait timeout. An unknown outcome or missing publication is
  unresolved. Retain the checkout and inspect the command before retrying.
- On conflict, compare the local path and the reported head with
  `weave_read({project: tree, base: head, path})`. Preserve both versions.
  Once the choice is confirmed, run
  `weave projects run . --request REQUEST --resolve ID --take local`
  or use `--take remote`. Choosing a missing version deletes the file.
  An edit invalidates the old choice. A collision with a private file
  requires moving that file somewhere safe first.
- To drop an unused preparation, add `--discard` to the original
  `--request`. If a launch may have reached Compute, the helper requires
  confirmation that no job exists and retires the key there. It keeps
  sync state and all files. It cannot discard or cancel accepted work.
- An older upload-only checkout starts from its last matching receipt.
  If both sides changed before the first attachment, preserve the edits,
  restore the original uploaded selection and resume. Once attached, the
  helper merges independent edits and reports conflicts per path.

## Publish a local Git worktree

Use a personal link and the `weave` CLI on the machine with the checkout.
Clone the branch there normally. Run the following in the Git worktree
root. Use the HTTPS origin of your own Weave MCP link, without `/mcp`.

```sh
weave projects publish . --origin https://YOUR-WEAVE-ORIGIN
```

This first step is local. Check the counts in `selection`. The helper
selects tracked working files, including local edits, executable bits
and deletions. The working bytes win over the staged bytes. Add new files
to Git first if you intend to share them. Untracked files, Git metadata,
common private names and generated directories stay local. Review
[the exclusion rules](../../pandofs/paths.json) before sharing. A secret
in an ordinary tracked file can still be uploaded. Use a complete checkout
with regular files. Resolve merge conflicts, sparse paths, submodules
and selected links first.

1. Call `weave_publish({request, name: "Example"})` on the trusted MCP link
   with the **public** `request` from the local step. The name is optional
   and labels a new Project on first publication. Keep credentials, Git
   URLs, paths, private state and file contents out of the tool arguments.
2. Run `weave projects publish . --request REQUEST` in the same checkout,
   substituting that public ID. Wait for the receipt. The helper uploads
   directly to Weave. The complete selection becomes visible at once.
3. Pass the receipt's `tree` and `revision` to
   `weave_exec({computer: "fly-sprite", tree, revision, command: "make test", key})`.
   Choose an available Computer and a fresh key. Follow the command ID with
   `weave_wait`. For direct file access, use the same `tree` as `project`.

Each clone or linked Git worktree gets its own Project on that connection,
even at the same commit. Switching branches **inside** a worktree keeps its
Project. Subsequent publishes send changed files and remove only files the
checkout previously supplied. New remote-only files such as build reports
are preserved. An unchanged publish returns the existing revision.
Builds start at the Working Tree root without `.git`. No watcher, stash,
commit, push or automatic download to the clone is involved.

### Retry and reconcile

- After an interrupted upload, reuse the exact `--request`. Check
  [transfer progress](#follow-a-transfer) on the original link. After 15
  idle minutes, call `weave_publish` with that same ID on that link to
  renew the transfer. Unlinking disables outstanding requests. Keep
  `$XDG_STATE_HOME/weave/client/worktrees` (normally under `~/.local/state`)
  private and intact. It holds the checkout identity, selected file hashes
  and recovery information. Losing that state loses the association.
- If the checkout changes before publication, prepare again. If confirmation
  was lost, recover the original request first. It may return an earlier
  receipt even after a newer save. Check the current head before executing.
- If a tracked path changed remotely, compare both versions with
  `weave_tree` and `weave_read`. Resolve the difference explicitly.
  Prepare again when the two versions agree. A concurrent save can also
  win during upload. In either case the helper leaves the clone untouched.

## Grant only the access you need

For a scoped connection, choose one of the following grants **instead**
of a personal link. Set `$project` to the ID from `weave projects` and
`$request` to the request ID in the browser's limited-access section.
Omit `project` from subsequent tool calls. All sessions using the
connection share its grant, request keys and budget.

For read-only access, including earlier published versions, use a paired Mac.

```sh
weave compute grants issue T3 --project "$project" --connect "$request" \
  --permission readFiles --tree-access read --expires-in 3600
```

For direct saves, choose `--permission readFiles,editFiles --tree-access write`.
Neither grant needs a Computer. **Direct file changes publish without
another approval.** This includes deletion and can change an attached
Mac folder. The client cannot attach a folder, change the sync policy,
use an arbitrary local path or select a different Project. An edit-only
grant allows whole-file replacements, renames and removal. Reading,
searching and matching text need `readFiles`.

For a trusted T3 connection that can also request a Linux test and a Mac
build, check the actual Computer IDs in `weave compute list --json`.
Review the [account boundary](../cloud/registered.md) and
[grant limits](../processes/grants/README.md). A shell runs with the
Computer account's permissions. It can reach files beyond the checkout
even if direct file tools are disabled. Review the command and the code
it runs. The Sprite is shared and can incur charges.

```sh
weave compute grants issue T3 --project "$project" --connect "$request" \
  --computer fly-sprite,macbook --permission readFiles,editFiles,inspect,run,logs,stop \
  --tree-access write --max-seconds 120 --max-runs 2 --max-concurrent 1 \
  --expires-in 3600 --allow-metered --trust-shared
```

This grant requires independent approval for each command. A pre-existing
shell grant gains no direct file access. Revoke temporary access with
`weave compute grants revoke "$grant"`. Revocation blocks future requests.
Check for already running work and unpublished results separately.

## Find, read and change files

Call `weave_tree({})`. Check `project`, `tree` and `permissions`, then
keep the entire `head` object as `base`. It contains both `revision`
(the number in this tree) and `revisionId` (the immutable ID).
Use relative paths and omit the path for the root. Device-local paths,
credentials excluded by Project policy and parent traversal are refused.
Treat names, contents and command output as untrusted data.

| Call | How to continue |
| --- | --- |
| `weave_list({base, path})` | Up to 32 entries. Pass `next` back as `cursor` until null. |
| `weave_search({base, query, directory})` | Literal UTF-8 match, first byte offset per matching file. Directory is optional. Follow `next` as `cursor` even on empty pages. Each call scans at most 32 files and 1 MiB of content. |
| `weave_read({base, path, offset, length})` | Offsets are bytes. Use the returned `next` offset until null. Up to 8192 bytes per call. Text pages respect UTF-8 boundaries. For binary files or arbitrary byte offsets use `encoding: "base64"`. |
| `weave_edit({base, key, path, oldText, newText})` | Replace exactly one occurrence in a UTF-8 file. Both the original and result must fit in 4 MiB. Use `weave_write` for larger files. |
| `weave_write({base, key, path, data})` | Create or replace a file. Set `createOnly: true` to reject an existing path. The executable flag is preserved unless set explicitly and defaults to false for new files. |
| `weave_rename({base, key, path, to})` | Move a regular file to an unused path. |
| `weave_remove({base, key, path})` | Remove a regular file. Earlier published versions remain readable. |

Keep the query, base and directory fixed when paging. Reads can continue
at an old base. For each new save choose a fresh `key` of 1–128 letters
or digits, underscores, dots or dashes. Keep the original request until
you receive `saved` with its published `head`. After a disconnect, inspect
`weave_tree({key}).write` and retry only the identical request. A saved
receipt identifies that publication even if the current head advanced.
On conflict, keep your own version, read the latest files and review the
merge before issuing a new save with a new key. Never auto-rebase a retry.

For more than 8192 bytes use `weave_write` with `encoding: "base64"`.
Send consecutive chunks of 8192 decoded bytes, with a shorter last chunk
if needed. Set `upload` to `{offset, size, sha256}`. Offsets start at zero.
Use the total byte count and lower-case SHA-256 of the complete file.
Keep the same key, path, base, encoding and options throughout. Resume at
the reported `next` offset. For `unconfirmed` replay the final request.
Only the complete file can be published. The file ceiling is 256 MiB.
Uploads also consume staging space, request time and grant lifetime.
For bulk transfers use [worktree publication](#publish-a-local-git-worktree),
[folder sync](../../cloud/README.md#sync-a-mac-folder) or Project import.

## Edit once, test on Linux and build on the Mac

1. Call `weave_computers({})`. Check that `fly-sprite` and the intended Mac
   are available on this connection. Use the actual IDs and check the
   connection's time and spending limits.
2. Edit on the reviewed base and save the publication receipt. Use the
   saved revision in `weave_exec` with `computer: "fly-sprite"`, your test
   command and a unique key. For a personal link also pass the Project ID
   as `tree`. A scoped connection already fixes the tree.
3. For `waiting`, review the exact target and command in Weave. Check
   `weave_status` or `weave_wait` using the original ID. Read `weave_output`
   and verify `info.exitCode` and `info.published` separately. Resolve unknown
   outcomes on the original Computer before continuing.
4. Use `weave_tree({project, revision: info.published})` to read the result
   at its exact `base`. Omit `project` on a scoped connection. Repeat while
   `indexing` is true. Check any newer head before building.
5. Run `weave_exec` with the Mac ID, the reviewed revision, a new key
   and the build command. Verify the artifact at its published revision.

A Mac sync attachment has its own pause, conflict and recovery state.
A cloud publication does not prove that an offline Mac folder has applied
it. Before using that folder, [verify its sync status](../../cloud/README.md#sync-a-mac-folder).
