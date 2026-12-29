# One personal Weave installation on Cloudflare

The `weave` Worker serves a single Dispatcher. Each native Thread has a
Pi Durable Object and a single Pi journal. A separate object holds the
dedicated ChatGPT grant. The Mac CLI, Mac app and iPad app use their usual
signed connections. They do not need a Host to keep a Thread alive. Pairing a
device replaces its current Dispatcher and does not migrate previous work.

**Already paired?** Open **Home → Projects & files → New Working Tree**.
Enter a name, select a source and choose **Create Working Tree**.

* On the Mac, select **Mac folder** and [review the local files](#import-a-mac-folder).
  Choose [**Set up sync**](#sync-a-mac-folder) after import if you also want
  edits to flow back to that directory.
* On either device, select **GitHub repository** to [review a branch](#github-import-and-git).
  Public repositories work without a login. Private access and pushes
  require an owner grant for that repository.
* **Empty Working Tree** starts with no files. You can import later.

Open **Files** to check the result and **New Thread** to start work in that
tree. The original Working Tree and its Threads remain available.
A [command](#using-the-computer) publishes when it finishes. Wait for that
revision before changing the same files elsewhere.

## Build and configure

Use Node 24, jq, Cargo and read access to the private PandoFS repository.
The production build embeds a static Linux x86-64 copy helper for disposable
Sprites. Reusable Sprites need the owner-installed binary before switching
the Worker. The build resolves its TypeScript client through `pandofs/Cargo.lock`. The
bundle check requires the private service and rejects the local simulator.
From the Weave root, use the two package lockfiles and run the isolated tests.

```sh
npm ci --prefix compute --ignore-scripts
npm ci --prefix durable
npm ci --prefix cloud
rustup target add x86_64-unknown-linux-musl
cargo build --locked --release --manifest-path compute/runtime/Cargo.toml
cargo build -p weave-cli -p weave-holder -p weave-host
install -m 700 compute/runtime/target/release/weave-runtime target/debug/weave-runtime
cargo build --locked --manifest-path pandofs/Cargo.toml --bin weave-sync-engine
install -m 700 pandofs/target/debug/weave-sync-engine target/debug/weave-sync-engine
export WEAVE_TEST_SYNC=1
export WEAVE_TEST_TREE_CLI="$PWD/target/debug/weave"
cd cloud
npm test
export XDG_CONFIG_HOME="$HOME/.config"
export PATH="$PWD/node_modules/.bin:$PATH"
cf auth whoami --profile personal
```

Use the dedicated `personal` profile. In the dashboard select **Personal**
and export the full account ID from its URL as `CLOUDFLARE_ACCOUNT_ID`.
The deployment script checks the profile, exact ID and live account name
before passing any installation secrets to `cf`. The default profile also
lists an individually named account. It is a separate account. Check the
Worker name, bindings and subdomain before every deploy.
The account must have R2 enabled. Create `weave-personal-tree` as a new
private Standard bucket on that same account. Check public development
access and custom domains are off. Leave lifecycle expiry, CORS, public
caching and other writers off. Keep the bucket dedicated to this installation.
Give the service only the Worker binding. No S3 keys are needed.
Only on first installation run `npm run owner -- init https://weave.YOUR-SUBDOMAIN.workers.dev`
with the actual origin. This exclusively creates a mode-0600 file under
`$XDG_CONFIG_HOME/cloudflare/weave/production.json`. Keep it in protected
operator storage. The independent random bearer authorizes pairing and grant
administration. Losing the sealing key makes an existing grant unreadable.
Never paste either into an app, logs or command-line arguments.

```sh
cf workers list --profile personal
./deploy --dry-run
# Check all five SQLite classes, R2, hidden secrets and active work.
./deploy --publish
npm run owner -- status
```

Keep preview URLs and invocation logging disabled. The root URL returns 404. When enabled, MCP serves public OAuth discovery
and challenges unauthenticated tool requests. Status checks the authenticated service, connected devices and
inference policy without opening a Thread or refreshing OAuth.

## Cloud Projects

**Home → Projects & files** lists every Working Tree, including those
under **No Project**. Use **New Project** to create an optional group.
Open a Working Tree to read or edit **Files**, **Run command** or start
a **New Thread** on either device. Select that tree in another Thread to
share it. A new Thread with no selected tree gets a private reservation.
Reading it shows an empty directory. The first file write initializes the
tree once and adds it to the library.

**Rename** and **Move** change the catalog only. Removing a Project leaves
its trees in **No Project**. Closing a Thread retains its files. **Fork**
takes an exact source revision and starts an independent tree. Neither
membership nor a shared name grants access. Pending approvals keep their
original targets when a Thread changes trees.

```sh
group=$(weave trees create-project Studio --key studio-1 | jq -er .project.id)
tree=$(weave trees create Fieldwork --project "$group" --key fieldwork-1 | jq -er .tree.id)
weave trees
weave trees head "$tree"
weave tree --tree "$tree" ls
weave thread create --tree "$tree"
weave compute exec macbook --tree "$tree" -- make test
```

Omit `--project` on `weave trees create` for an ungrouped tree.
Use `weave trees fork SOURCE NAME --revision N --revision-id ID` for
a copy and `weave trees move TREE --ungroup --expected VERSION` to
remove membership. Get the metadata version from `weave trees`. It changes
independently of the file revision from `weave trees head`. After an
interrupted request reuse its key with the original arguments.

`working` is the original Working Tree. A named tree keeps its `p-` ID,
including those previously called Projects. Group IDs start with `g-`.
For compatibility, the old `weave projects` commands, existing MCP grants,
owner scripts and Git controls still use the tree ID in a field named
`project`. Use `weave trees` to manage groups and fresh names. In the older
examples below, set `project="$tree"` for a named tree. Never use a group
ID as a file or command target.

When this Mac is paired with the cloud and its Host belongs to another
Dispatcher, `weave projects` follows the device pairing, just like
`weave thread create`. Use `weave projects --host-locations list` for the
Host's catalog. Pass `--host-locations` before `add`, `clone`, `rename`,
`update` or `remove` to manage those locations. The CLI never switches
catalogs after a connection failure. Offline listings identify the last
successful refresh and are specific to that pairing.

A local Dispatcher socket takes precedence. With no local socket and no
device pairing, the CLI lists the joined Host's Projects. A development
`WEAVE_DISPATCHER_DIR` disables both remote choices and the personal cache.

File commands without an ID address the original Working Tree. The original repository
still uses the flat bucket keys. Each new repository uses a separate prefix
under `weave-projects/`, with its own history and upload receipts.
The Dispatcher holds names and Thread bindings. Include the Working Tree ID
when checking or exporting a named tree. A backup of the original tree
excludes the named Working Trees.

```sh
# In cloud/
npm run owner -- --project "$project" tree-verify
npm run owner -- --project "$project" tree-backup "$new_directory"
```

Use `--tree "$project"` with the independent reader for that copy. Retain
the IDs from `weave trees` with your recovery
records. That inventory contains private names.

The reusable Sprite has a separate checkout directory for each Working Tree.
One grant and one monthly spend limit cover them all. Different Threads
can run simultaneously. Commands with no Working Tree share the machine's
scratch space. Separate Working Trees can each have a writer. A second
writer to one checkout waits and must still match its approved input.
Pending changes and uncertain outcomes keep their original reservation.
Review the existing command before trying again. CPU, memory, disk and
network ports are shared. Run only code you trust on this personal Computer.

## Working Tree files

Create the empty history once, after checking the deployed binding and
confirming an unused bucket. File access works independently of model sign-in.

```sh
npm run owner -- tree-initialize initialize-empty
npm run owner -- tree-status
npm run owner -- tree-verify
```

The first command reserves a fixed empty genesis. Repeat that exact command
after an interrupted initialization. On success it returns the **current**
head. Do not run it to recover missing data. Normal reads, deployment and
restarts never create a tree.

### Live revisions and the R2 archive

A successful save names the **live** revision in the Working Tree's
Durable Object. A device, Pi, a trusted client or a Computer can use it
immediately. An alarm copies objects to R2 and checks the results before
advancing the archive marker. A Working Tree can have a newer revision
than its independent backup. Reads never switch to an older head. An
uncached object can still require R2.

Use the owner terminal in `cloud/` to check one Working Tree. Omit
`--project "$project"` for the original Working Tree.

```sh
npm run --silent owner -- --project "$project" tree-archive-status
npm run --silent owner -- --project "$project" tree-flush
```

Compare `head` and `archived` by both revision number and ID. A null
`archived` means the archive has no confirmed revision yet. `pendingBytes`
and `pendingObjects` include staged uploads. `nextAt` is the earliest
retry time in Unix milliseconds, or zero. `error` reports the last
archive failure. `tree-flush` captures the current live head once, waits
for that exact revision and prints it. Other writers may continue. The
command is safe to repeat, though a new invocation selects a new target.

Before an export or a change of writer, pause all writers to this tree
and run `npm run --silent owner -- --project "$project" tree-drain`.
This also flushes uncommitted staging. Check for zero pending objects and
matching heads. Repeat for every named tree and the original tree before
changing the installation's storage writer. Keep the existing Worker and
Durable Object identities. An older R2-only Worker cannot see a queued
revision. Even after draining, a second writer can fork the two histories.

During an outage the alarm retries with backoff. The live tree can
continue accepting edits that fit in the durable queue. If the queue
fills, keep the original checkout and operation receipts and wait for
space. For a conflict or an unexpected archive marker, stop writers and
preserve **both** stores. Do not initialize another history or discard
the live state. See [ADR 0051](../docs/adr/0051-live-working-tree.md).

### Check the retained history

Run `tree-verify` on the trusted owner Mac after building `cloud/`. The
operator downloads the object index and streams retained contents into
the pinned PandoFS verifier in memory. Each read checks the listed ETag
and uses at most 512 KiB per request. This can take minutes. Devices can
continue reading. An edit during verification invalidates the result.
Verification and backup both drain the queue first and fail on a changed
head. The check writes no local export. For histories beyond the verifier's
bounds, use [independent recovery](#independent-recovery).

Keep a separate record of the last
confirmed revision number and hash to detect rollback. The Tree object
checks continuity against its last confirmed revision after a restart.
A brand new object with no independent anchor can still accept a
consistent older copy.

Open **Projects & files** from Home or search for it with ⌘K. Choose a
Working Tree and open **Files**. The Mac and
iPad can edit UTF-8 text up to 256 KiB per file. A failed save retains the
draft in the open window. Retry the identical operation if the reply was
lost. A conflict offers a separate copy or explicit reload.

Use **Next** and **Previous** to browse up to 128 entries at a time.
The pages stay on the same revision, including when another device saves.
**Refresh files** opens the latest revision. Browsing reads only metadata.
Use **Save a copy** beside a file to download the listed revision, including
binary files up to 256 MiB. You can cancel while the download is in progress.
The native app checks the size and SHA-256 before opening the system save
picker. Keep enough space for the temporary file and the saved copy.

`weave tree read` selects the current revision unless you supply
`--revision`. Redirect binary output to a file. The CLI verifies the entire
stream before exiting successfully. A failed command may have emitted a
prefix, so check its exit status before using the download.
`weave tree write` accepts up to 256 KiB. Use
[folder import](#import-a-mac-folder) or a command to publish larger files.

```sh
weave tree ls
# Use the exact revision from ls. Keep the key for a retry of this edit only.
printf 'First line\n' | weave tree write notes/hello.md --create-only --expected "$revision" --key example-1
weave tree read notes/hello.md

# Keep the existing download until the new one is complete.
weave tree read assets/archive.bin --revision "$revision" > archive.bin.part &&
  mv archive.bin.part archive.bin
```

The signed directory advertises `workingTreeDownloadV1` for both the
original `working` tree and named Working Trees. A download uses one binary GET at `/tree/file` on the
paired origin. Each request signs the path, revision, range and ETag with
the paired device key. A proof works once and needs a device clock within
one minute of the Worker. After an interruption the native clients can
make two more attempts, pinning the original revision and resuming at the
next byte. Closing the app or CLI ends the transfer. A new invocation
starts at zero. Devices cannot retrieve bucket URLs or staged changes.
The CLI uses paged reads with older Dispatchers that lack this feature.

Pi tools keep their scoped client for bounded reads. No Thread, running Computer or model
grant is needed to browse, create, rename or remove files. The bucket is
private. Its administrators and the service can read the files. Removing a
file retains its history. There is no PandoFS client-side encryption in this
profile. Exclusions such as `.git`, `.env`, private key names and build caches
are a path policy. They cannot detect a secret in a normal source file.

### Import a Mac folder

In a named tree, choose **Make available in Weave → Choose folder**. Pick a
normal folder or the root of a Git checkout. The preview reads local files
and compares them with the tree's current revision. Check additions,
replacements, exclusions and everything that stays in place. **Import files**
publishes one revision. Use **Files** to review it on either device.

```sh
folder=/absolute/path/to/project
weave trees make-available "$tree" "$folder"
# Read the preview, then paste its approval in place of REVIEW.
weave trees make-available "$tree" "$folder" --approve REVIEW
```

Git selections use tracked bytes as they are on disk, including edits.
Select **Include untracked** or pass `--include-untracked` on both calls
to include untracked files allowed by Git. Ordinary folders include all
supported files outside the local-only path policy. The filter cannot
identify a secret stored under an ordinary name. Review the paths before
approving. Symbolic links and hard links in the selection are unsupported.

The preview and transfer receipts are private to the paired Mac. No
local contents are sent before approval. Import never writes to the
source folder. An active sync attachment will apply Working Tree changes
to its own folder, including changes from imports.
Missing local files never delete Working Tree files. An interrupted upload
can use the same approval, even after a restart. An edit to the source
or destination before publication requires a new preview. Importing
a folder is a one-time copy and leaves Git metadata on the Mac.

Use the same `COMPUTE_HOME` for the standalone controller and the paired
CLI. If that folder has an outstanding command result, complete
`compute resume ID` before handoff. Review any conflicts on the original
machine. Once the publication is confirmed, Pi can use the hosted files
with the source and build Computers offline. [Direct synchronization](../pandofs/direct/README.md)
remains available separately.

### Sync a Mac folder

Open **Set up sync → Preview imported folder** after importing. You can
also open **Folder sync → Choose folder** in a named tree. Choose the
matching checkout or a new empty directory. An empty folder downloads the
Working Tree. If the tree has advanced since the import, an exact match with the
receipt lets Weave reconcile the newer edits. Otherwise match the original
untracked setting, import first or choose a fresh directory.

Review both the path and revision. **Start two-way sync** allows other
devices and Threads to change and delete files on this Mac. Only attach
a trusted folder. File contents, executable bits, new files and deletions
flow both ways. A per-user login job checks about every 15 seconds while
the Mac is awake, even with the app closed. It backs off on failure. Keep
the folder and its private `.weave-sync-…` sibling together. Mac privacy
settings may require permission for the command-line tool to reach the
folder. You can [install both tools with the app](../app/docs/mac.md).

Current omissions stay local. A new regular file is eligible even if you
excluded untracked files from the original preview. At a Git root, new
ignored files stay local. A plain folder does not interpret `.gitignore`.
The [path policy](../pandofs/paths.json) also keeps known private and
generated names out. It cannot identify secrets in source files. A new
exclusion that overlaps a shared or pending file blocks sync for review.
Git metadata stays on the Mac. A Weave branch change can update the
attached files without switching the checkout's Git branch.

Open **Folder sync** for the last verified pass, pending work and conflicts.
Pause before large local changes. A request already in flight can finish.
Retry a lost reply to check the original publication. To resolve a conflict,
compare the exact versions, save a separate copy if you want both and choose
the Mac or Working Tree version. Choosing an absent version deletes the file.
Stop the editor before preserving a displaced save. Detach retains local
files and recovery state. Reattach by its original ID to reconcile offline
edits. Do not delete the state folder to clear a conflict.

```sh
weave projects sync "$project" preview "$folder"
# Review the folder and exclusions before substituting the new approval.
weave projects sync "$project" attach APPROVAL
weave projects sync "$project" status
weave projects sync "$project" pause
weave projects sync "$project" resume
weave projects sync "$project" retry
weave projects sync "$project" compare CONFLICT
# Choose local or remote only after reviewing both sides.
weave projects sync "$project" resolve CONFLICT local
weave projects sync "$project" detach
weave projects sync "$project" reattach ATTACHMENT
```

Pass `--include-untracked` to preview if it was used at import. To sync
on demand only, preview with `--manual` and use `retry` for each pass.
Linux uses this manual mode. A new device pairing cannot take over an
attachment made with the previous key.

### GitHub import and Git

Choose **New Working Tree → GitHub repository** or **Import GitHub** in a
named tree. Use `owner/name` and an optional branch. The preview reads
repository and tree metadata. Review the branch, exact commit, exclusions
and changes before confirming. The service verifies the selected Git
blobs and publishes the files together. A branch that moves during
import needs a fresh review. You can close either client and reopen
**Git → Inspect pending review** to continue a staged operation.

If the Working Tree contains your Mac checkout, select **Keep the current
files**. This links the remote commit as a baseline without overwriting
your edits. Absent files appear as local deletions. Review these
carefully, especially after a partial checkout. If an existing local
branch has the remote's name, the preview gives the name under which
Weave will retain its old tip. A linked tree can check out a different
remote branch from the same repository into a clean Working Tree.

**Git** shows changes, file diffs, local branches and unpublished commits.
Set your name and email on the first local commit. A commit records all
changes at the reviewed Working Tree revision. A file save or a commit
does not update GitHub. Local branches and commit metadata live in
the tree's Durable Object. File bytes come from retained PandoFS
selections. An R2 file backup alone cannot restore unpublished Git refs.

**New branch** carries edits to the new branch. Switch branches with a
clean tree. **Pull** fast-forwards a clean branch without unpublished
commits. **Review push** lists the repository, reference, commits and
changed paths, including intermediate edits. **Push to GitHub** authorizes
uploading those objects and a non-forced reference update. A failed
update can leave unreferenced objects on GitHub. Resume after a lost
reply to check the remote tip. On divergence, both sides keep their
versions. Use a new branch or reconcile with a separate Git client.
A branch update affects GitHub workflows just like an ordinary push.

The CLI uses the same review. Inspect each response and replace the
uppercase placeholders with the corresponding approval or offset.

```sh
weave projects github "$project" owner/repository --branch main
weave projects git "$project" review APPROVAL --offset NEXT
weave projects git "$project" apply APPROVAL
weave projects git "$project" status
weave projects git "$project" diff src/main.ts
weave projects git "$project" commit -m 'Update the entry point' --author 'Your Name' --email 'your-address@example.org'
weave projects git "$project" apply COMMIT_APPROVAL
weave projects git "$project" push
weave projects git "$project" apply PUSH_APPROVAL
```

Use `--keep-local` on the GitHub command to link a baseline. Use
`branch NAME`, `switch NAME` or `pull` for another review. An interrupted
`apply` takes the same approval. `abandon APPROVAL` clears unfinished
preparation after checking for a completed publication.

Public imports can use anonymous GitHub access. Private repositories
and pushes use a separate repository grant. In the owner terminal,
obtain a dedicated fine-grained token for one repository with Contents
read, or read and write for a Working Tree that can push. Use the least
access required. Do not use a machine login, place a token in a command
argument or paste it into a Thread. From `cloud/`, using a protected
single-token file outside all shared directories, run

```sh
npm run owner -- --project "$project" github-authorize owner/repository read < "$token_file"
npm run owner -- --project "$project" github-status
npm run owner -- --project "$project" github-revoke owner/repository
```

Use `write` instead of `read` only for push access. The broker restricts
calls to the named repository and checks its numeric identity. Sealing
binds the grant to the tree and permission generation. Revocation
removes its use in Weave. Revoke the token on GitHub separately to
invalidate it everywhere. No token goes to a paired page, agent, Sprite
or Working Tree. Push approvals govern the built-in Git operations.
They do not sandbox code that uses its own credentials.

GitHub can throttle access, truncate [recursive trees](https://docs.github.com/en/rest/git/trees#get-a-tree)
or reject [large Git blobs](https://docs.github.com/en/rest/git/blobs#get-a-blob).
Use a Mac folder import for an incomplete listing. Large selections use
a verified [archive](https://docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar)
where practical. Excluded regular files, symbolic links and submodule
entries stay in Git by their existing object IDs. Weave does not run
Git hooks, fetch submodules or replace Git LFS pointer files with external
objects. Text diffs are bounded. Review binary and large files separately.

<a id="import-a-project"></a>

### Owner import into the original Working Tree

Run the owner tool from `cloud/` on the Mac. Point it at the **root** of
an existing Git working copy or an ordinary folder. The Mac is needed for
the initial import. After that you can use the shared files and start
commands directly from either paired device.

```sh
project=/absolute/path/to/project
preview="$(mktemp)"
npm run --silent owner -- tree-preview "$project" > "$preview" && jq . "$preview"
```

Review the additions, replacements and excluded paths before continuing.
The local preview contains filenames. Keep it private. If `changed` is
zero, the selection already matches and you can skip the import command.

```sh
approval="$(jq -er .approval "$preview")"
npm run --silent owner -- tree-import "$project" "$approval"
weave tree ls
```

Preview reads the source locally and compares it with a retained
Working Tree revision. It sends no source contents. A Git root contributes the working
bytes of **tracked files**, including dirty edits. Untracked files, Git
history and submodules stay out. For an ordinary directory the selection
includes hidden files as well as visible ones. Review the [path
exclusions](../pandofs/paths.json) and remove sensitive content yourself.
Regular executable files named `build` are eligible. Directories named
`build` are local. Symlinks, multiply linked files and special files
cannot be published. Empty directories have no independent identity.

Import places the approved files at the Working Tree root. A replacement
overwrites the path shown in preview. Other remote files stay in place.
This is a one-time import. Editing the source folder later does not update
the Working Tree automatically. Repeating an import requires a fresh preview for any
new selection. A preview with no changes needs no upload.

For a lost reply, keep the original directory unchanged and use the same
approval. The owner tool checks the source again, resumes from private
receipts beside the installation settings and verifies the exact published
operation, even after a later edit. If the Working Tree changed first, the
import cannot commit against that newer revision. Review a new preview.
There is no automatic overwrite on conflict. An interrupted upload can
leave unreferenced private objects in the bucket.

### Independent recovery

An independent restore recovers the **archived** prefix. First compare the
[archive status](#live-revisions-and-the-r2-archive) and the trusted live
revision. If the latest acknowledged edit is missing from R2, retain the
Durable Object and recover its queue before restoring. Use a compatible
Worker and reader for PFSP1, PFSP2 and packed history.

Pause all writers and choose a new directory in private storage. Only the
owner terminal can request a flat archive. The Worker reads objects with
their original ETags. It refuses unexpected keys. The terminal writes
`pandofs.private` last and aborts if the head changed. A copy can include
abandoned uploads. Treat the whole export as private, including failed
attempts. Keep incomplete directories separate from verified backups.

```sh
# From cloud/, after building the bundle
npm run owner -- tree-backup "$new_directory"
# Use the exact pinned PandoFS source and build the independent reader.
manifest="$(jq -r '.compilerOptions.paths["@pandofs/contracts/private"][0]' ../pandofs/dist/tsconfig.json)"
root="$(dirname "$(dirname "$(dirname "$manifest")")")"
CARGO_TARGET_DIR="$PWD/dist/reader" cargo build --release --locked --manifest-path "$root/Cargo.toml" --example recover_private
reader="$PWD/dist/reader/release/examples/recover_private"
"$reader" --private-service --tree working --bucket-copy "$new_directory" --since "$trusted_id" --restore "$restore_directory"
```

Compare the last printed ID with the independently recorded head. Choose
an absolute destination with no symlinks outside the archive. The reader
requires a fresh restore directory. Use `--revision "$older_id"` to
restore a previous snapshot. Set `WEAVE_TEST_PRIVATE_READER="$reader"`
for `npm test` to exercise this offline path as well.

To rehearse recovery, `npm test` copies the R2 objects into a new isolated
installation without Durable Object state. It checks historical receipts and
the current file, corrupts a copy and checks that access fails. The original
bucket stays intact. In an incident preserve the whole original bucket,
including metadata, head, intent and history pages. Stop writers. Verify a
consistent copy in isolation and compare the expected head before restoring
service. File history alone does not restore device identities, the grant,
Pi journals, Processes or unpublished edits.

After building both bundles, run the two-device WebKit check from the root.

```sh
pandofs/build --cloud
cd app
bun run build
WEAVE_TEST_PANDOFS="$PWD/../pandofs/target/debug/pandofs" WEAVE_TEST_PRIVATE=1 bun run ui:cloud
```

## Run a command or Terminal

Chat, file tools and MCP calls can run without a Computer. Choose one by
name only when you need execution. The private Fly Sprite wakes on
demand, so it can serve an iPad with the Mac and homelab offline. New work
cannot silently switch to another Computer. Each permanent Computer has
its own connection and private checkout. See [register a Computer](../durable/cloud/registered.md).

### External client access

The optional [hosted MCP endpoint](../durable/mcp/README.md) lets a
trusted client such as T3 Code use Compute without a Weave installation.
On a paired Mac or iPad use **Home → Linked clients** to review the
browser code. A personal link gives every session on that connection
access to all current and future Working Trees and Computers until unlinked.
File changes publish immediately and ordinary commands run without review.
Personal shells run with the OS account's permissions outside the Working Tree too.
Use a [scoped grant](../durable/mcp/README.md#scoped-access) for a single
Working Tree, limited [file access](../durable/mcp/files.md) or command review.
Existing connections retain their grants. Find pending requests on Home.
Review or unlink a client without waking a Computer. The private
Dispatcher and Process bindings stay internal. Omit `COMPUTE_MCP` to
disable the HTTP adapter.

For a Git checkout on another machine, install matching `weave` and
`weave-sync-engine` binaries there. A personal client can authorize
[one command with sync before and after](../durable/mcp/files.md#run-from-a-local-git-worktree)
using `weave_worktree_run`. The checkout holds the private request proof.
The Dispatcher binds that request to the original link, command, Computer
and first reconciled revision. Compute keeps the command handle. Renewing
the transfer on the same link does not allocate another command. An
upload-only proof cannot authorize a download or a launch.

Use [transfer progress](../durable/mcp/files.md#follow-a-transfer) to
distinguish file transfer from waiting on a Computer. A new acknowledged
batch or a check of an accepted active command extends the 15-minute idle
deadline. Reading progress, reporting local counters and repeating a
receipt do not. After an interruption keep the checkout, private sibling
directory and helper state together. Resume the same request.

On a compatible connection, the Dispatcher authorizes a
[direct transfer to the hosted tree](../pandofs/README.md#packed-worktree-transfers).
The helper renews its two-minute upload lease automatically while the
authorization remains valid. Six pages can make progress independently.
A lease never authorizes a read, publication or command. Unlinking a client
also prevents it from collecting pending receipts. Keep the same request
after a connection failure, including a lost seal or publication reply.

Upgrade the Worker and [archive reader](../pandofs/README.md) before
installing the matching sync engine and CLI. Existing clients can read
published packs through the new Worker. A pre-pack Worker or offline
reader cannot open a repository after the first packed publication.

### Link a direct Compute helper

Use this on a trusted machine that has standalone Compute, the PandoFS
directory adapter and the existing personal Weave MCP link. Direct runs
stream a directory through the Dispatcher to the selected Computer. Files
return to the original checkout without a hosted Working Tree or R2 copy.
The Computer retains a private copy. A command without `--here` uses scratch.

Before enabling concurrent execution, verify the assignment is idle and
install the pinned Linux `pandofs-attach`, [compute-directory](../pandofs/direct/compute-directory)
and [compute-task](../compute/engine/sprites/compute-task) in
`/usr/local/libexec` as root with mode 0700. Use the
[assigned verifier requirements](../pandofs/direct/README.md#assigned-sprite).
Install the matching Linux [weave-runtime](../compute/runtime/README.md) in
the same directory as root with mode 0755. The unprivileged replica and
cleanup processes also need to execute it. The supervisor needs private PID and mount namespaces, procfs,
setpriv and timeout. Keep `/var/lib/weave-compute` private to root.
Do not run a separate Fly controller against this machine.

1. From `cloud/` on the owner machine, use
   `npm run --silent owner -- computer-status` to check the assigned
   machine and read `helperTarget`. This public identifier pins the
   organization, machine and monthly allowance.
2. On the client, install [weave-compute-link](../durable/scripts/weave-compute-link.mjs)
   beside `compute`. With the controller idle, run
   `weave-compute-link install ORIGIN TARGET` with the exact HTTPS
   origin and that identifier. Keep the private configuration and
   `managed.key` on this machine. Running `weave-compute-link` again
   prints only the public request.
3. Compare the origin and target on both ends. Use the public request and
   target from that machine alone. On the owner machine run
   `npm run --silent owner -- computer-install-helper REQUEST.TARGET`.
   Check a lost reply with `computer-check-helper REQUEST.TARGET`.
4. Through the existing trusted personal MCP connection, call
   `weave_link_compute` with the displayed `arguments`. This grants
   everyone using that OS account direct execution and directory transfer
   on the assigned machine. A scoped connection cannot activate a helper.
   Revocation or narrowing of the underlying grant blocks the helper too.
   Check `compute inspect fly-sprite` on the client.

### Enable registered Computers on a specific helper

An existing helper stays limited to its assigned Sprite until the owner
enables this option. It grants every process under the caller's OS account
access to all current and future Computers on that personal link. Commands
on a permanent Computer run as the registered OS user and can access files
outside the checkout. Only enable this on a fully trusted client.

1. On each registered Mac or Linux machine, put the matching pinned
   `pandofs-attach` beside the outbound `weave` executable, owned by that
   user or root and executable only by the intended account. Restart the
   idle outbound Computer. No new pairing or Host join is required.
2. Compare the public request and target from the original helper as above.
   On the owner machine in `cloud/`, run
   `npm run --silent owner -- computer-enable-fleet REQUEST.TARGET`.
   Use `computer-check-fleet REQUEST.TARGET` to confirm. The setting is
   specific to this helper, grant and version. `computer-disable-fleet`
   with the same argument withdraws access to registered Computers.
   Unlinking the personal client revokes both paths. Re-linking does not
   restore this opt-in.
3. Use `compute --json list` and `compute --json inspect NAME` on the caller.
   Remote names match the authorized fleet. `local` stays on this machine.
   Offline Computers cannot run commands. A Computer without the verifier
   can accept plain commands and advertises `directories: false`.

Run `compute exec NAME --here -- make test` from the worktree
root. Use a distinct worktree for each independent build. Keep the local
command ID for `compute status ID`, `compute stop ID` or `compute resume ID`.
Check both the exit and the file result. The hosted entry has its own
process ID. A dropped client can leave the return pending. Keep the
original state and resume that handle, even after a cold stop.

### Measure Git worktree sync locally

See the [direct upload measurements](../docs/research/2026-12-21-binary-uploads.md)
for the latest T3 timings and the archive check. The
[original live measurements](../docs/research/2026-12-21-live-working-trees.md)
cover the first T3 to Sprite comparison.

The [generated checkout](../durable/cloud/test/worktree-fixture.ts) has
10,957 files and 137,698,154 bytes, including two files larger than one
pack. The test runs twice, with deterministic high-entropy bytes and
generated source text. It publishes each selection, changes one file to
14 bytes and checks an unchanged run. It uses local Git, the MCP client,
workerd and an isolated bucket. Its Computer is offline. No command starts.

After installing the build dependencies, run from the repository root.
Use optimized binaries when comparing times.

```sh
npm run check --prefix cloud
cargo build --locked --release -p weave-cli
cargo build --locked --release --manifest-path pandofs/Cargo.toml --bin weave-sync-engine
bin=$(mktemp -d)
install -m 700 target/release/weave pandofs/target/release/weave-sync-engine "$bin/"
WEAVE_TEST_PRIVATE=1 WEAVE_TEST_SYNC=1 WEAVE_TEST_PACKED=1 \
  WEAVE_TEST_TREE_CLI="$bin/weave" \
  node --test --test-name-pattern 'packed synthetic initial worktree benchmark' durable/cloud/test/mcp.test.ts
rm "$bin/weave" "$bin/weave-sync-engine" && rmdir "$bin"
```

Each timer starts with the authorized `--request` invocation. Compare the
first `upload` event with `seal` for packed transfer time. Use `published`
for the acknowledged revision and `launch` for readiness after verification.
The initial Git preview, authorization, remote installation and execution
are outside those timers. Compare the local `wire.requestBytes` counter
with the logical transfer size. Measure the archive barrier separately.

To measure installation too, run this before removing the temporary
binaries above.

```sh
WEAVE_TEST_PRIVATE=1 WEAVE_TEST_SYNC=1 WEAVE_TEST_PACKED=1 \
  WEAVE_TEST_TREE_CLI="$bin/weave" WEAVE_TEST_ATTACHMENT=1 \
  node --test --test-name-pattern 'a trusted checkout reuses its Computer' durable/cloud/test/mcp.test.ts
```

This uses the 10,957 generated files plus four tracked fixture files,
a local simulated Sprite and the real transfer helper. It restarts the
Worker between cold and unchanged runs, changes one file and checks the
returned edit on exit 7. The test counts manifest entries, changed entries
and file bytes separately.

### Owner setup and renewal

Run these commands from `cloud/` with the personal `flyctl` sign-in.
Inspect the existing status first. A ready Computer requires no setup.

```sh
npm run --silent owner -- tree-status
npm run --silent owner -- computer-status
flyctl sprites list --org personal --prefix weave- --json | jq -r '.org.name'
# Once, only for an authorized new installation, with that exact organization
npm run --silent owner -- computer-install "$personal_org"
```

The Mac creates a stopped machine with 1 vCPU, 1 GiB of memory, a 10 GiB
disk and a 60-second idle setting. It sets and reads back a **USD 5 monthly
limit** before handing over access. [Fly measures this per Sprite in UTC](https://docs.fly.io/sprites/sprites-2/spend-limits).
It stops the Sprite on reaching the limit. Metering can lag. Cold storage
and storage egress fall outside the limit. [Current cold storage](https://docs.fly.io/sprites/sprites-2/overview)
costs about USD 0.02 per GiB per month. A zero reservation in the Process
details means the provider meters actual usage against the shared limit.
Weave doesn't charge a fixed amount per run. A limit reached before
publication can leave work pending until the machine may start again.

The Worker checks the grant before sealing it. Its [one-year child](https://docs.fly.io/sprites/api/2026-12-01/tokens/mint-a-token)
allows read, exec, start and stop on the immutable ID. It cannot provision,
destroy, change spending or mint access. The owner keeps organization access
on the Mac. Before `startBy`, while the Sprite is cold and Weave is idle,
renew with the name from `computer-status`. Times are Unix milliseconds.

```sh
npm run --silent owner -- computer-renew "$name"
```

The owner command checks the exact ID, label and organization, installs the
replacement and confirms the new grant fingerprint before revoking the old
child. A lost response requires checking `computer-status` against the
private receipts. Never provision a replacement to recover an uncertain
handoff. For isolated disposable tests only, `computer-provision` retains
its separate USD 0.10 limit, two-hour child with destroy access and
single-run behavior.

### Using the Computer

Open **Home → Computers**. Choose the Computer, optionally select a Working
Tree, and run a command. Select **Interactive Terminal** to keep a shell
open. Reopen it on the other device under **Recent commands**. Closing a
view leaves the command running. Use **Stop** or exit the shell to finish.
Check the deadline on managed commands.

```sh
weave compute exec fly-sprite -- uname -sm
weave compute attach fly-sprite "$project"
weave compute exec fly-sprite --tree "$project" --pty -- bash -i
weave compute connect "$id"
# Ctrl-] detaches
weave compute status "$id"
```

With no tree selected, commands use a separate private directory on the
Computer. These files do not sync. For a hosted Working Tree, `--tree` automatically
attaches and checks the replica before launch. Use `weave compute detach`
to remove an idle attachment. Local caches may remain. Read the [command
reference](../protocol/api/README.md#compute) for exact retries and controls.

The personal Sprite keeps a directory per Working Tree. Overlapping
machine-only runs may share an Environment until its last use. On first
use Weave places the approved
files on disk. A later command rechecks the actual files. An exact match
skips both the manifest and the file transfer. When the revision changes,
the Tree compares directory IDs, skips identical subtrees and sends only
the changed entries. The receiver verifies the reconstructed PandoFS root
before applying a change. Renames and changes of executable bit can reuse
local content. A stale approval cannot silently select a newer revision.

A wide change, interrupted install or older Computer can use the paginated
manifest. Reusing a file still requires a verified digest. Unexpected
idle edits and failed proofs block launch. Computer checks read the files
even when the [Git helper](../durable/mcp/files.md#follow-a-transfer)
can skip local content reads. Both checks take time on large trees.
See the [three live runs on one Sprite](../docs/research/2026-12-21-computer-attachments.md)
and the [earlier load tests](../docs/research/2026-12-18-incremental-working-trees.md).

Long transfers can span multiple Worker alarms. Leave the same command open
or reopen it later. During checkout, Weave rechecks the approval and disk
before it launches the command. During publication, it resumes the stopped
copy at a verified page boundary. A successful checkpoint keeps the original
reservation. An unconfirmed launch never authorizes a second execution.

A command owns this directory until it exits. Devices can still edit the
live Working Tree. A running shell sees the files it started with plus
its own changes. A conflicting device save leaves the stopped selection
available for recovery. Keep project files in the initial working directory.

The private PandoFS profile supports up to 131,072 regular files, 262,144
entries including directories, 256 MiB per file and 32 GiB of logical
content. Weave also checks 512 UTF-8 bytes per path, 255 per component
and 64 components. Metadata bounds, the Worker request budget, available
disk space and execution time can impose lower limits. In particular the
10 GiB Sprite needs room for the system, dependencies and temporary files.
The app's 256 KiB text editor and CLI write limit still apply to individual
direct edits. The owner importer and the Sprite transfer file bodies in
pages of up to 4 MiB. The Computer streams larger published files from
one pinned revision and writes them in verified blocks. Disposable test
grants still use small snapshots.

For Pi, narrow searches to a subtree with at most 4,096 files and 32 MiB
of input. Globs and subtree moves can examine up to 16,384 descendants.
These are [per-operation limits](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/service/private.md).
For a broader search you can approve a shell on the Computer.

Budget for retained history as well as the current tree. This [storage
format](https://github.com/jacobfvanzyl/pandofs/blob/4803f8078c627e31f084166a0c05a96ed03095e6/docs/service/private.md)
retains at most 16,384 revisions including genesis. Plan a verified export
and migration before reaching that limit. The online audit has its own
bounds including 9,000 verification reads and 512 MiB of distinct file
contents. A large project can require the offline reader from the start.

Regular files and their executable bit sync. [Local-only paths](../pandofs/paths.json),
including `.git`, `.env` and dependency caches, stay on this machine and
can survive across commands. Treat all code on this Sprite as belonging
to one trust domain. The Sprite can reach the network and sees the checked-out
contents. It receives no R2 credential, provider grant or Weave bearer.
Keep credentials out of commands, logs and project files.

### Recovery and cleanup

Each command runs under its own PID namespace supervisor. Stop targets that
command. Even after a nonzero exit or cancellation, collection requires a
confirmed exit and a protected receipt that all descendants have stopped.
A missing proof leaves the result uncertain. Other commands, verifier
transfers and file returns keep the machine awake.

For hosted trees, the Compute object records the approved base, operation,
digest, page position and private receipts. Files stay on the Computer while
PandoFS saves the changes in SQLite and archives them to R2. Weave commits
only a complete selection and checks its exact proof. Unchanged commands
reuse the original revision. A private helper removes the finished
Environment. Only the last user confirms a cold stop. The replica, ID,
spending limit and sealed grant survive. No wake is scheduled while idle. After
a lost reply, check `computer-status` and the existing command before
doing anything else. Never rerun the original command to recover publication.

- With `pending.digest`, save the stopped copy to a new private directory.
  If a newer revision won, inspect both. To retain the current files and
  import the stopped files under a separate `Recovered-…/files/` folder,
  explicitly confirm the digest. The combined tree must fit the same limits.
  If the current files change again, inspect the latest revision before
  repeating. Wait for the command to show a published revision.
- With `captureTicket`, collection failed twice before usable bytes were
  staged. Preserve the machine. Investigate unsupported files, links, size
  and provider failures. Keep a separate copy of any irreplaceable edits.
  If it is safe and there are at least ten minutes left on the grant, the
  owner can authorize **one** more paid scan. This cannot resume the command.
- With `cleanupTicket`, both paid cleanup attempts went unconfirmed.
  Check the stopped Sprite and receipt before authorizing one more
  cleanup. This can only retry the recorded directories. A lost cleanup
  reply cannot trigger a fresh command or repeat a successful publication.
- With an unknown launch, uncertain provider state, expired grant or
  unsuccessful cleanup, retain the machine and receipts. Check the exact
  name, ID, owner label and state with the personal Fly account. A timeout
  cannot prove the command stopped, the files were saved or the disk was
  deleted. Do not authorize another machine over unresolved work.
- For a disposable test Sprite only, once `retired`, revoke the child using the saved name. The owner tool
  checks absence independently. Local allocation receipts under
  `$XDG_CONFIG_HOME/cloudflare/weave/computers/` contain resource and child IDs.
  Keep them private, including after an interrupted handoff.

```sh
npm run --silent owner -- computer-status
# Use only the action matching the verified state
npm run --silent owner -- computer-rescue "$new_directory"
npm run --silent owner -- computer-keep-both "$digest"
npm run --silent owner -- computer-retry-capture "$capture_ticket"
npm run --silent owner -- computer-retry-cleanup "$cleanup_ticket"
npm run --silent owner -- computer-revoke "$retired_name"
```

#### Lost standalone Sprite launch

When the provider never acknowledged a noninteractive, Computer-only
launch, Weave keeps the command outcome unknown. The reservation counts
against the connection and the Sprite appears unavailable. The owner can
release that one reservation after independently stopping the machine.
This path refuses attached files, Terminals, known sessions and pending
publication or cleanup.

1. From `cloud/`, run `npm run --silent owner -- computer-check-unknown "$command_id"`.
   A `released` response is final. Continue only for `held`. Check
   `computer-status`, the local installation receipt, the Fly ID, owner
   label, personal organization and spending limit. Check
   `flyctl sprites sessions list --org personal --sprite "$name" --json`.
2. Confirm there is no other work and the owner accepts losing suspended
   memory. If still suspended with no sessions, run
   `flyctl sprites stop --cold --org personal "$name"` once. Check the
   current state independently after any interruption. Keep the disk.
3. Once Fly reports `cold`, run
   `npm run --silent owner -- computer-release-unknown "$command_id"`.
   The service verifies the exact assignment, grant, configuration, limit
   and cold state before releasing the lease and queue slot together.
   Recheck with `computer-check-unknown` after any lost response.

This neither wakes the machine nor deletes the command's private home or
working directory. The old command keeps its ID, original key, output and
unknown outcome. Never repeat it to recover a missing exit.

## Administer devices

Run `npm run owner -- pair "My iPad"` or `npm run owner -- pair "My Mac"`.
Open the five-minute, single-use link in Weave on that device. Keep codes
private. The Mac app and CLI share a Secure Enclave identity. The iPad
uses its own identity. Check `npm run owner -- status` after pairing. To
disconnect one device and invalidate its identity use
`npm run owner -- revoke-device DEVICE_ID`. The bearer stays off the device.

## Subscription

This installation uses Pi’s [Sign in with ChatGPT](https://docs.pi.dev/latest/subscriptions)
through the public [Responses API](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference).
It is a personal, self-hosted service. Access depends on the signed-in account
and the models available to it. The installation cannot accept API keys,
switch to metered API billing or borrow credentials from a Host.

From `cloud/`, check `npm run owner -- status` first. For a new grant, run
`npm run owner -- login` in an interactive terminal. Open the local URL
on this Mac within ten minutes. Review Weave on `auth.openai.com` and sign
in with the intended ChatGPT account. The browser returns a single-use
code to a random loopback port. Leave the terminal open until the
installation confirms the sign-in. Never share the link or paste the
callback into a chat. No token or verifier goes to a paired device.

`configured` confirms the grant is stored. `inference` stays `blocked` until
the operator explicitly verifies plan access. After authorizing one short
use of the subscription, run the following commands.

```sh
npm run owner -- check-subscription
npm run owner -- status
```

The check lists available models, requires `gpt-6.3-astra`, then asks for
the literal reply `WEAVE_OK` once with no files, history or tools. Only
the exact completed response enables turns. A durably recorded attempt
prevents an automatic retry after a disconnect. A `pending` result means
the upstream outcome may be unknown. A `failed` result includes a phase
and, where available, an HTTP status. Do not repeatedly sign in to work
around a refusal. Inspect the failure first.

The checked-in `CHATGPT_INFERENCE=verified` requires both a verified grant
and permission to send. To block all inference at deployment, omit this
binding. Paired users can still replay, cancel and work with files. A
blocked submission never enters Pi’s queue. To remove the active grant,
run `npm run owner -- revoke-grant`. That immediately fences access on
Weave, forgets the stored tokens and attempts upstream revocation. If
revocation is uncertain, remove the authorization in ChatGPT as well.
Previously sent requests can finish. The installation retains its host
identifier and verified registration for the same account.

One turn admits up to 24 provider requests. Each has a 240-second timeout
and no automatic model retry. The [plan route](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
rejects `max_output_tokens`. Weave monitors streamed output and rejects
responses exceeding 4,096 reported output tokens or 16 KiB of deltas.
These checks limit what Pi accepts. The provider can count tokens generated
before cancellation. Templates may impose smaller allowances.

The dedicated Personal installation passed its single live subscription
check on 18 December 2026 (15 input tokens and 7 output tokens). The
earlier installation was disabled. Its new authorization was revoked and
both pairings removed. The legacy Codex grant stays sealed there.
A separate synthetic Thread on Personal completed a live `weave_edit`
after approval. The Mac verified the bytes and replayed one successful
edit. The [cross-machine report](../docs/research/2026-12-18-personal-compute.md)
covers live publication, Terminal reconnect, grant rotation and cost.

See [the local harness](../durable/cloud/README.md) for synthetic model,
authorization, replay, schedule and restart tests.
