# Run a command with a directory

Use this optional adapter when the caller has the files. For example, run
`compute exec macbook --here -- make test` from a Git worktree. The named
Computer gets a separate working directory. The caller gets any changes
back after the command, even if the program fails. This path needs no
Project, hosted Working Tree, bucket, Weave pairing or model.

## Try both ends on one machine

Use the [standalone Compute package](../../compute/README.md) on macOS or
Linux with access to the private PandoFS source pinned by this repository.
Run the following from the Weave checkout with `jq` installed. The example
uses temporary directories for the package, controller and sample files.
The development adapter and its verifier must remain outside the directory
that you send. Put the built files in a private, stable location for regular
use. The controller loads the adapter as trusted code.

```sh
npm ci --ignore-scripts --prefix durable
npm ci --ignore-scripts --prefix compute
build_root=$(mktemp -d)
./compute/scripts/package "$build_root/compute"
export PATH="$build_root/compute/bin:$PATH"
export COMPUTE_BINARY="$build_root/compute/bin/compute"
./pandofs/build --direct
export COMPUTE_HOME="$build_root/state"
mkdir -m 700 "$COMPUTE_HOME"
(
  umask 077
  jq -n --arg module "$PWD/pandofs/dist/direct/index.mjs" \
    --arg helper "$PWD/pandofs/target/debug/pandofs-attach" \
    '{computers:[{id:"desk",kind:"local"}],
      workspace:{module:$module,options:{binary:$helper,trustedLocal:true}}}' \
    > "$COMPUTE_HOME/config.json"
)
mkdir -m 700 "$build_root/example"
cd "$build_root/example"
echo original > input
compute exec desk --here --script 'cat input > result'
cat result
compute history
```

Keep the state directory and the private sibling `.weave-sync-*` beside
the source. The same owner and configuration recover the history, pending
transfers and the next command's baseline. If the source's parent is
read-only, synchronization cannot create its journal. Do not point a new
controller at a checkout with an outstanding return.

To run on a [connected Mac or Linux Computer](../../compute/README.md#registrations),
configure the workspace on both sides before obtaining the descriptor.
Each installation has its own binary paths and private state. The two
verifiers exchange bounded binary frames over the authenticated connector.
The caller selects its own path. The Computer receives an opaque reference.
For local MCP, start `compute mcp --here` from the authorized directory.
The hosted MCP server has no access to that directory.

Only use trusted commands. A local or connected program runs as the
Computer's OS user. A separate folder provides no OS security boundary.
The adapter doesn't authenticate or filter the content of your source code.

## What travels

* In a Git worktree, start at its root. The selection includes tracked
  working bytes and eligible non-ignored untracked files. The verifier
  follows the current branch, or the exact commit for detached HEAD.
  It leaves the index, refs, hooks and Git credentials alone.
* In an ordinary folder, regular files are eligible. Both modes apply
  [local-only paths](../paths.json), including Git metadata, common
  credentials and generated directories. Keep secrets out of eligible
  files. Unsupported links, nested repositories and unsafe paths can block
  synchronization. Review any private ignore rules before use.
* Before launch the controller verifies the exact snapshot at both ends.
  Each new request checks the checkout identity, selection and permission.
  If the peer disconnects before replying to the initial offer, the
  controller rechecks permissions, selection and the exact plan before
  repeating the offer once. This never reruns a command or repeats a write.
  The Rust verifiers negotiate reusable content and sparse changes and
  can fall back to a full transfer. They persist operation IDs, explicit
  deletes, receipts and acknowledgements. The receiving verifier can
  refuse an interrupted operation before a new plan replaces it.
* By default the computer works on that input until the process and its
  writers stop. For a supported permanent Computer, `--continuous` also
  reconciles saves while running. Applications can see intermediate files.
  Wait for any required reload in the application itself. The controller
  finishes the active transfer before final capture.

## Problems and recovery

`compute status ID` shows the command result separately from the files.
Use `compute resume ID` after a dropped connection, lost acknowledgement
or interrupted cleanup. Retain both folders while a result is uncertain.
Never repeat the program to recover a delivery. A new branch or replaced
checkout blocks application. Restore the original destination first.

For conflicting local saves, inspect the paths and exact variant IDs.
Use `compute resume ID --local ID_A --remote ID_B` to select one side of
each conflict. A newer save invalidates the selection. An independent
local edit may survive and be sent on the next command.

When the caller cannot receive results, a retaining Computer keeps its
copy. An embedding that uses a disposable peer must provide a separate
durable return store before launch. The [return adapter](pending.ts) takes
a private conditional bucket binding, reauthorization and a retained-base
check. The controller verifies the original operation, pair, scope, input
and output before reporting `secured`. It can then release the peer.
It reclaims the temporary data after verified application, or on explicit
owner discard with `compute discard ID --root ROOT`. There is no expiry
that discards unclaimed results. The bundled configuration creates no
bucket and provisions no disposable machine.

## Profile the Sandbox Zero file path

The [profiling runbook](../../docs/research/2026-12-29-sandbox-verification.md)
builds a temporary Direct module with timings for selection, Git, filesystem
calls and each verifier operation. It leaves the deployed adapter and native
verifier unchanged. Use only with disposable integration fixtures.

## Existing hosted Working Trees

An embedding can supply a trusted `workspace.options.authority` module
by absolute path. Its asynchronous `repositories()` returns a read-only
map of tree IDs to scoped PandoFS `HostedBinding` instances. See
[hosted synchronization](hosted.ts) and the [test binding](direct.test.ts).
Use `--tree ID --revision N --revision-id REVISION_ID`. The adapter checks
the live pin before dispatch and conditionally publishes to that tree.
If another writer advances the revision, keep the isolated copy and
resolve the conflict. An archive flush is a separate durability operation.

To turn an ordinary folder into a hosted Working Tree, use
[`weave trees make-available`](../../cloud/README.md#import-a-mac-folder).
This is a separate, previewed handoff. The paired CLI checks this owner's
pending results before proceeding.

## Registered Mac and Linux Computers

The [Weave relay](../../cloud/README.md#enable-registered-computers-on-a-specific-helper)
uses the Computer's authenticated outbound connection. The connector
advertises direct directory support only when a private `pandofs-attach`
is available beside its executable. The Dispatcher binds each directory
to the helper, registered identity and local pair. The connector chooses
the path beneath its own private state and runs the verifier with a clean
environment. The command runs as the local account. This is a storage
boundary for independent builds, not an OS sandbox.

The Host checks the exact input again before launch. An open writer
receipt fences transfers until command exit is confirmed. Interrupted
transfers can resume from the paired journals. Use `compute resume ID`
for a retained return. Connections through this relay use synchronization
before and after a command. Continuous mode requires a different adapter.

## Assigned Sprite

Only enable `workspace.options.assignedVerifier` on a controller with
an owner-prepared image. It must provide the root-owned, non-writable
by others [fixed entry point](compute-directory), [weave-runtime](../../compute/runtime/README.md) and `pandofs-attach`
under `/usr/local/libexec`, isolated verifier state, and the unprivileged
command account with UID and GID 23456. The command account must have no
access to administrative commands or credentials. The entry point accepts
only the controller's 64-digit hexadecimal reference. It locks that
directory while a verifier is running. The standalone assignment adapter
confirms a cold stop before capturing writes and retains the disk.

For the [Weave relay](../../cloud/README.md#link-a-direct-compute-helper),
the existing owner holds a reservation for each directory and maps the
local pair to a private directory on that Sprite. The command supervisor
mounts the selected copy and records an exit only after reaping all of the
command's descendants. The controller returns edits using that proof, even
while another directory is busy. The last user releases the machine. A
missing proof blocks collection and preserves the checkout. Boat currently
accepts plain commands only.

## Verification

`pandofs/build --direct` builds the pinned helper and runs isolated
transfer, recovery, CLI and MCP checks. Set `WEAVE_TEST_TREE_CLI` to
an absolute Weave executable to include the paired CLI's direct subcommand.
[The benchmark](benchmark.mjs) also runs locally. Supply `COMPUTE_BINARY`
and `PANDOFS_ATTACH` as absolute paths to release builds, then run
`node pandofs/direct/benchmark.mjs`. It uses a fresh 10,957-file fixture,
checks executable mode, verifies a one-byte edit and returned result,
and reopens the controller. It measures command wall time separately from
verification, execution and delivery. See the [local results and
reproduction steps](../../docs/research/2026-12-21-direct-compute.md).

For Sandbox Zero, the [ownership handover profile](../../docs/research/2026-12-29-sandbox-handover.md)
separates tree scans, containment checks, ownership changes and file
sync. Use the profiling patch only in a throwaway copy of the pinned
source. It adds diagnostics to the test verifier's reply.
