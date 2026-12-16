# Weave

This repository holds the weave Host, its clients (the `weave` CLI, and the app for Mac, iPad and iPhone), and an independent trackpad project. Earlier iterations (Portal, Alpha, the product protocol and their experiments) were retired in ADR 0014 and are recoverable from Git at commit `e30f6e93`; ADR 0015 brought Alpha back as the app.

| Path | Ownership |
| --- | --- |
| `rpc/` | The Rust JSON-RPC driver (`weave-rpc`) for machine connections over Unix sockets, WebSockets and in-process streams. No agent runtime. |
| `protocol/` | The Host protocol (`weave-host-protocol`): wire types, roles, error codes and versions, with golden snapshots, the JSON Schema the app's TypeScript comes from (`tests/schema.rs`, feature `schema`), and the permission policy. No I/O. Specs in `docs/specs/`. |
| `protocol/compute/` | Internal TypeScript contract for leasing Computers and running processes (WVE-318, ADR 0048). The simulator and Pi command bridge live in `durable/compute/`. See `protocol/compute/README.md`. |
| `protocol/thread/` | The native Thread protocol (`weave-thread-protocol`, WVE-308, ADR 0047). TypeScript owns the v2 wire contract in `v2.ts` (WVE-311). Run `npm run generate --prefix durable` to update its Rust bindings and JSON Schema. The v1 reader and replay rules remain in Rust. No ACP dependency or I/O. See `docs/specs/wve-309-thread-v2.md` for the current contract and `docs/specs/wve-308-native-threads.md` for v1. |
| `host/` | The weave Host (`weave daemon`) serves machine resources, including Sessions, files, terminals and screens, over local and Dispatcher-carried connections. Read `host/AGENTS.md`. |
| `durable/` | Strict TypeScript for the native Pi Durable Thread authority, local and Durable Object execution (ADR 0047, WVE-309). Pi owns the journal, queue and approvals. Run `npm run typecheck --prefix durable`. See `durable/native/README.md`. |
| `coppermind/` | The portable Coppermind document library (`weave-coppermind`, ADR 0046). Reads and writes self-contained capture files. Keep UI, storage and networking in the callers. |
| `dispatcher/` | The Dispatcher (`weave dispatcher`, ADR 0027) keeps Projects and triggers, routes native Threads and their Bot names, and carries device connections to joined Hosts. Runs no agents. Read `dispatcher/AGENTS.md`. |
| `edge/` | The optional public webhook Worker (WVE-117). One SQLite-backed Durable Object per Dispatcher. See `edge/README.md` for local tests, deployment and recovery. |
| `remote/` | The server's end of remote access (`weave-remote`), which the Host and the Dispatcher share: the WebSocket, which the Dispatcher listens on and a Host serves over the connections it opens to it; the Dispatcher's turning it on with pairing and its Tailscale Serve entry, whose `Serve` a Host uses only to remove the one it made before WVE-197; pairing offers and signature checks; and the first requests on a Host's connection to the Dispatcher it joined. Each program keeps its own devices, and only the Dispatcher pairs any. |
| `host-client/` | A Rust client of the Host (`weave-host-client`): hello, typed requests, the Host's messages in order; a WebSocket to the Dispatcher and device credentials, a Host's Secure Enclave key among them; and connections the Dispatcher carries to the person's Hosts (`carry`), the only way a client off a Host's computer reaches it; and the computer's own pairing with the Dispatcher (`paired`), which the CLI and the Mac's app share. |
| `cli/` | The `weave` binary and its subcommands (`weave-cli`), Host autostart and its launchd and systemd services included. Read `cli/AGENTS.md`. |
| `protocol/api/` | TypeScript-owned Weave operations (WVE-310). Generate the Rust CLI bindings and discovery catalog with `npm run generate --prefix durable`. |
| `screen/` | The optional `weave-screen` helper on macOS 14 and later. The Host runs one process to share chosen windows or its dedicated Virtual Desktop. Read `screen/AGENTS.md` before working in it. |
| `fake-screen/` | A scripted screen helper for isolated Host and Dispatcher tests. It needs no display access. |
| `holder/` | The holder (`weave-holder`, ADR 0022): keeps one terminal's PTY, shell and screen alive for the Host, with libghostty-vt, which it builds with Zig at the commit `ghostty.toml` pins. Read `holder/AGENTS.md`. |
| `app/` | The weave app: a React client of the weave Host for the Mac, iPad and iPhone, in one Tauri shell (ADR 0032, ADR 0033, ADR 0039; WVE-91, WVE-204, WVE-221): `app/src-tauri`, a crate outside the Cargo workspace whose core links `weave-host-client`. It lists the person's Sessions under their Projects, which it adds and changes too (WVE-220), and shows each as tabs of Blocks, laid out from the document its Host keeps (ADR 0031, WVE-203), and opens Bots as named native Threads (WVE-310). It draws terminals in the page, with libghostty-vt built to WebAssembly at the holder's pin (WVE-205). Read `app/AGENTS.md` before working in it. |
| `trackpad/` | Independent native iPhone/iPad trackpad and Mac companion; WVE-81. Read `trackpad/AGENTS.md` before working in it. |
| `scripts/` | `update-hosts`: rebuild weave in release, install a copy in `~/.local/bin` and restart the Host, here and on the person's other computers over SSH. `sweep-build`: keep only the latest debug build. |
| `docs/adr/` | Decisions, from ADR 0008 on. |
| `docs/specs/` | The Host protocol (WVE-85), remote clients (WVE-90) and the Dispatcher (WVE-175). |
| `docs/research/` | Dated research: evidence, not implementation requirements. |
| `docs/agents/` | Tracker and domain guidance. |
| `docs/hardware/` | The person's hardware that agents use, such as the bridge Pi: what it's for, how it's set up, and the rules for using it. |
| `.agents/tools/linear/` | Deliberately isolated, pinned tracker CLI. |

Preserve credentials, Host state, unrelated dirty work, and remote deployments. Do not commit secrets or edit installed dependencies directly. Repository cleanup is not remote deployment teardown. Before Docker work, take the context your instructions name and pass it explicitly; do not assume local Docker.

Issues use Personal Linear workspace `jacobfvanzyl`, team WVE, and the pinned CLI in `docs/agents/issue-tracker.md`; install it with Bun 1.3.14 (`bun install --cwd .agents/tools/linear --frozen-lockfile`). Follow `docs/agents/triage-labels.md` and use the canonical tracker state for task titles. Tracked implementation needs an issue association. Domain vocabulary lives in `CONTEXT.md`; read `docs/agents/domain.md` and relevant ADRs before changing it.

How work goes here:

- **"Pick up WVE-NN" means plan it first.** Read the issue and the code, then bring a short plan: the person's commands, what agents see, what clients show, the issue's open questions, and your recommendations. Settle them with the person and build only once they agree. Research and read-only spikes are fine meanwhile.
- **Move the issue's status yourself, without asking,** as the work actually moves: In Progress when it starts, then In Review, Done or Canceled. Read the issue back to check, retitle the thread to match, and mention the move in your reply. Move it because the work moved, not because a commit or a run exists.
- **Commit and push on `main`.** Don't make a feature branch unless asked. Make one commit per logical change, with the WVE issue in its subject (`feat(app): … (WVE-NN)`). Before pushing, `git fetch`, and push only if `origin/main` hasn't diverged. Ask before rewriting anything already pushed.
- **weave serves one person** (ADR 0035): don't design for several people on a Host, channels or hosted tenancy.

## The Rust workspace

The Rust crates form one Cargo workspace at the repository root (`Cargo.toml`), apart from the
app's Tauri shell (`app/src-tauri`), which keeps its own lockfile and builds with `bun run mac:*`
and `bun run ios:*` in `app/` (see `app/AGENTS.md`). The workspace builds
`weave`, the Rust CLI that also runs the Host and Dispatcher. Read the live issue before
implementation. Each crate's own guide is the `AGENTS.md` in its directory.

### Boundaries

ADR 0047 selects Pi Durable as the sole Thread runtime. Keep the native Thread
contract independent of the Host payloads. Triggers live in the Dispatcher.
A Bot names a native Thread. Never route agent work to a Host on failure.
Domain terms are in `CONTEXT.md`.

### Stack

Use Rust 2024, Tokio and insta snapshots. The interactive client is the app.
`weave-rpc` carries JSON-RPC 2.0 between machine clients, Hosts and the
Dispatcher. Register typed methods in `protocol/` and keep schema tests
and generated app types in sync. Thread commands live in `protocol/thread/`.

### Connection rules

Handlers run synchronously in arrival order. Forward work to the event
channel or use `cx.spawn` for asynchronous work. Send a watch response
before releasing the lock that lets its first change through.

A `Responder` dropped unanswered answers for itself, with an internal error, or
request-cancelled if the peer withdrew the request. Answer on every path.
The Host protocol and Dispatcher roles start from `Builder::new(role)`.

### Commands

Run from the repository root. `rust-toolchain.toml` pins 1.95.0. With Homebrew's rustup,
put `/opt/homebrew/opt/rustup/bin` on `PATH`.

```bash
cargo build
cargo test
cargo clippy --all-targets   # Codex's lint set; must be clean
cargo fmt
./target/debug/weave api list                     # discover operations
npm test --prefix durable
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```

`weave-holder`, which keeps the Host's terminals (ADR 0022), builds with the rest. Its first
build on a computer fetches the pinned Ghostty with git and builds libghostty-vt into
`~/.cache/weave/ghostty`, once per pin, which needs the network and takes a couple of minutes.
Unless `$ZIG` or `PATH` has the pinned Zig, it downloads that first. See `holder/AGENTS.md`. The
Host offers terminals only when `weave-holder` sits beside its own binary.

`scripts/update-hosts [--now] [--here | --hosts-only] [HOST...]` rebuilds the release here,
`weave-holder` included, copies both to `~/.local/bin`, and restarts the Host, then copies this
working tree to the hosts in `$WEAVE_HOSTS` over SSH, builds it there in `~/.cache/weave/build`,
installs rustup first if needed, and installs and restarts it there too. Named HOSTs are the only
ones it updates, this computer too with `--here`; `--hosts-only` leaves this one alone. The
installed `weave` is a copy, never a link into `target/release`, which the script replaces if it
finds one: launchd won't start a program in `~/Documents`, where this checkout may be, so `weave
daemon install` refuses one. A plain `cargo build --release` therefore leaves the installed weave
as it was. Use `scripts/update-hosts --here-only` for a local install with no remote updates.

`scripts/update-hosts --here-only --screens` adds `weave-screen` to this Mac. Future updates
include an already installed helper. Set `WEAVE_SIGNING_IDENTITY` to a named Apple Development
identity for stable macOS permission grants. Without an explicit identity, the installer can
reuse the installed helper's Apple Development identity. Installing does not ask for access.
`weave screens permissions` checks the running Host. Only an explicit local
`weave screens permissions --request` may prompt for Screen Recording and Accessibility.

Keep only the latest debug build, which otherwise grows with every rebuild and can fill the
disk: run `scripts/sweep-build` when done building. It brings the debug build up to date
(`cargo build`, `cargo test --no-run`, `cargo clippy --all-targets`), then removes every debug
artifact those didn't use, with cargo-sweep (`cargo install cargo-sweep --locked`), and the
incremental caches of what went, which hold the same object files by hard links. Debug builds
carry line numbers only, and none for dependencies (`[profile.dev]` in `Cargo.toml`): full debug
info took 41 GB for one build of the tests, against 20 GB. `cargo clean --profile dev` and a
build still starts over. Leave `target/release` alone: `scripts/update-hosts` builds on it
incrementally, and plain `cargo clean` removes it; `sweep-build` leaves it as it is.

The workspace also builds and passes its tests on Linux, x86_64 and aarch64 (WVE-116), where the
Host runs as a systemd user service. There's no CI, so check changes to platform code there, in
Docker on the context your instructions name (never assume local Docker), with the working tree piped in
and named volumes for the registry and `target/`; `--platform linux/arm64` runs the same on
aarch64 where the engine emulates it:

```bash
git ls-files -z -co --exclude-standard -- . ':!app' ':!trackpad' \
  | COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --null -T - -czf - \
  | docker --context <context> run --rm -i -e CARGO_TARGET_DIR=/target \
      -e WEAVE_GHOSTTY_CACHE=/target/ghostty \
      -v weave-linux-cargo:/usr/local/cargo/registry -v weave-linux-target:/target \
      rust:1.95-trixie sh -c 'apt-get update -qq && apt-get install -y -qq cmake clang git \
        && mkdir /src && tar xzf - -C /src && cd /src \
        && cargo test && cargo clippy --all-targets'
```

Under that emulation two WebSocket tests with 100–200 ms deadlines, `dispatcher/tests/devices.rs`'s
since WVE-197 moved them from the Host's, time out; for
aarch64 proper, a lima VM on Apple silicon runs natively (`limactl start --vm-type=vz
template:debian-13`, `LIMA_HOME` on the External disk and `.mounts=[]`, then the same commands
with `cargo test -j 3` in 6 GiB, and `limactl delete` after).

The service itself needs systemd as PID 1 and a login over SSH: an Ubuntu or Debian image with
`systemd`, `libpam-systemd`, `dbus-user-session` and `openssh-server`, run with
`--cgroupns=private --security-opt writable-cgroups=true --tmpfs /run --tmpfs /run/lock` (no
`--privileged`) and `/sbin/init`, then `ssh <user>@localhost weave daemon install` inside it.

### Conformance

- Run the native Node and Worker suites for Thread changes.
- Review CLI help snapshots under `cli/src/snapshots` when changing commands.

### Conventions

- Clippy denies `unwrap`/`expect` outside tests. Use one `use` line per item.
- URL elicitations: show the full URL and its host, default to not opening, and open only
  on explicit consent. Never fetch the URL from the client.
- Preserve credentials. Do not read or store vendor CLI logins.
