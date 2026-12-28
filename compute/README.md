# Compute

Run one program on a named Computer. The controller owns machine selection,
admission, the queue, the durable command ID and retained output. The caller
chooses whether to include a directory. A Computer can run without any files,
hosted storage, Weave account or model.

The opt-in [Sandbox Zero pilot](../docs/research/2026-12-28-sandbox-zero.md)
uses the Node embedding to select a prepared Environment, reuse a private
instance within a Thread and return changes through PandoFS Direct.

## Run locally

Use Node 22.19 or newer and Rust 1.95 on macOS or Linux. From this directory
build a temporary package and give it a new private state directory.
This installs no service. For regular use, choose permanent locations for
both before connecting a Computer.

```sh
npm ci --ignore-scripts
build_root=$(mktemp -d)
./scripts/package "$build_root/compute"
export PATH="$build_root/compute/bin:$PATH"
export COMPUTE_HOME="$build_root/state"
compute list
compute inspect local
compute exec local -- uname -sm
compute exec local --script 'echo "$PWD"'
compute shell local
```

Arguments after `--` are literal. Shell syntax requires `--script` or
an explicit shell. The default location is private storage on the named
Computer. A local or connected program has its OS user's full permissions.
Private storage keeps different checkouts separate. Only run code and
connect controllers you trust with that account. Programs run unsandboxed.

The first invocation starts a private controller on demand. CLI viewers and
`compute mcp` share it. Use `compute serve` to run it in the foreground for
outbound connections. Keep the controller state, credentials and binaries
outside any source checkout. They default to a private directory at
`$HOME/.local/state/compute` with a `COMPUTE_HOME` override for state.
The controller exits when idle unless explicitly serving. A disconnected
viewer leaves the supervisor in charge of its command and descendants.

```sh
compute exec local --detach --key test-1 -- make test
compute history
compute status ID
compute follow ID
compute stop ID
compute resume ID
```

The key and original arguments recover a lost start response. Never issue a
new key to retry an unknown outcome. After launch, use the durable ID for
every control, including `compute follow ID --interactive` for an existing
PTY. Ctrl-] detaches. A cursor gap means earlier output was evicted. JSON
reports distinguish the process exit from the file result. An unsuccessful
exit is still returned after synchronization. A successful program with
outstanding file work exits the viewer with 75. Use `resume` for the
original delivery. It never starts a program.

## Optional files

Follow [directory setup](../pandofs/direct/README.md) to supply an adapter.
The local CLI resolves the current directory before contacting the
controller. The stdio MCP server gets no directory by default. Start
`compute mcp --here` inside **one** authorized directory to permit
`here: true` from that client. A client cannot supply a path. Interactive
controls separately require `--terminal-control`. The stdio client is
trusted with the configured Computers and can execute arbitrary programs.

```sh
compute exec macbook --here -- make test
compute exec macbook --here --continuous -- make watch
compute exec fly-sprite --tree TREE --revision 12 --revision-id REVISION_ID -- make test
```

Direct transfer synchronizes the input and returns edits, additions,
executable modes and deletions. It never implicitly publishes a hosted tree.
Opt-in continuous synchronization runs for the command's lifetime on
supported permanent Computers. It permits intermediate file states and does
not guarantee automatic application reload. The hosted form requires a scoped
authority, the tree ID and both revision fields. It conditionally publishes
against the selected live revision. A competing publication leaves the output
in the isolated copy.

`files.input` and `files.root` refer to the agreed input and returned
snapshot. Independent concurrent saves can remain local. `published` appears
only for hosted output. Transfer counts measure streamed bytes. Readiness,
return and hosted publication timers exclude process execution. If a save
conflicts, inspect the paths and exact IDs in `files.variants`. An absent
variant means deletion. The owner can choose each side explicitly.

```sh
compute resume ID --local CONFLICT_A --remote CONFLICT_B
```

A different save invalidates the choice. Use `compute resume ID` to refresh
the conflict. No MCP tool chooses winners or discards files. A secured
temporary copy remains recoverable even if its Computer goes away. To
abandon that **unapplied** return permanently, the owner must supply
`compute discard ID --root ROOT` using the matching result from status.
There is no timed deletion.

Weave users can select this registry explicitly with `weave compute direct list`,
`weave compute exec macbook --here -- make test` and
`weave compute direct status ID`. Place the standalone executable and its
runtime together, with `compute` beside `weave` or set an absolute
`WEAVE_COMPUTE_BIN`. Existing paired Weave commands keep using their
Dispatcher, authorization and command history. The hosted MCP server cannot
read a client directory. See [working with T3](../durable/mcp/files.md).

## Registrations

Without configuration the only Computer is `local`. An owner-only
`$COMPUTE_HOME/config.json` replaces that list. Use absolute paths and
mode 0600 on all credential files. Changing configuration invalidates live
access. Stop the controller and reopen it after a configuration change.
Do not repoint an existing name at a new installation.

```json
{
  "listen": 8800,
  "computers": [
    {"kind":"local","id":"here"},
    {"kind":"connected","descriptor":{},"keyFile":"/private/path/macbook.key"}
  ]
}
```

Replace the empty object with the exact JSON from `compute identify macbook`
on the remote Computer. Configure directory support on both ends before
obtaining the descriptor. Share a unique private file containing 32 random
bytes encoded as 64 hex digits only between these installations. Run
`compute serve` on the controller. The listener is loopback only. Use an
authenticated TLS proxy or a private tunnel for another machine. On the
Computer run the following command with your endpoint.

```sh
compute connect macbook --url wss://controller.example/computers/macbook --key-file /private/path/macbook.key
```

The connector pins its installation and descriptor, authenticates both
ends and initiates every connection. A disconnect can interrupt a file
stream. An incomplete stream cannot authorize launch. The local supervisor
retains the original process and its replay offsets. Release never shuts
down a permanent machine.

* A Sprite registration takes `kind: "sprite"`, an `id` and an
  `assignmentFile` with an existing [scoped reusable assignment](engine/sprites/assigned.ts).
  It checks the private machine ID, allowed actions and existing monthly
  allowance before use. It stops cold for the writer barrier and keeps the
  disk. Metering lag and disk storage are outside that allowance. No
  provisioning, allowance changes, destruction or administrative token.
* A [Weave relay registration](../cloud/README.md#link-a-direct-compute-helper)
  connects the controller to a managed Computer. The owner can also enable
  discovery of their registered Mac and Linux Computers through that link.
  Use `compute --json list` and `compute --json inspect NAME` to check
  availability and permissions. `local` stays on the caller. A disconnected
  Computer stays named and offline. A connector without a verifier can run
  plain commands but refuses `--here`. All clients share the existing machine,
  command history and budget. The controller stores a private helper key.
  The Fly credential stays with the service. Use a single controller for
  the assigned machine.
  Independent commands and distinct directories run concurrently. Another
  writer to a busy checkout waits in order. A queued command can be stopped
  without interrupting active work. Use separate Git worktrees for parallel
  builds from the same repository. Resources and network ports are shared.
  This relay supports commands and on-demand file sync. Use the paired
  command surface for interactive Terminals.
* A Boat registration takes `kind: "boat"`, an `id`, existing `sandbox`,
  absolute `directory`, `tokenFile` and positive `runMicros`. Set a
  controller `budgetMicros` for reservations. These owner estimates do not
  bound an external invoice. The adapter uses detached commands and retains
  process and history IDs with separate stream offsets. Only the fixture
  contract has been tested. Interactive terminals and attached writes are
  unavailable on this adapter.

## Embedding and testing

`npm pack` produces an independently installable ES module with declarations.
The [contract](contract/) contains the machine and workspace interfaces.
The root exports the command service, the Node entry exposes native
transports and the cloud entry adapts a Durable Object's SQLite transaction
boundary. Supply an access check, one controller per pool and separate
provider databases. IDs convey no permission. Weave embeds these contracts
in its [operation catalog](../protocol/api/README.md). Its existing command
fingerprints, approvals and native Process records keep their identities.

```sh
cargo build --locked --manifest-path cli/Cargo.toml
npm test
./scripts/consumer
```

Tests use isolated directories and HTTP/WebSocket fixtures. They require
no vendor sign-in. The optional integration suite also checks real native
processes, restart, typed conflicts, lost acknowledgements and recovery
from the independently authorized temporary store.
