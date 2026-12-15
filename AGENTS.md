# Weave

This repository holds the weave Host, its clients (the `weave` CLI and TUI, and the app for Mac, iPad and iPhone), and an independent trackpad project. Earlier iterations (Portal, Alpha, the product protocol and their experiments) were retired in ADR 0014 and are recoverable from Git at commit `e30f6e93`; ADR 0015 brought Alpha back as the app.

| Path | Ownership |
| --- | --- |
| `protocol/` | The Host protocol (`weave-host-protocol`): wire types, roles, error codes and versions, with golden snapshots, the JSON Schema the app's TypeScript comes from (`tests/schema.rs`, feature `schema`), and the permission policy. No I/O. Specs in `docs/specs/`. |
| `protocol/thread/` | The native Thread protocol (`weave-thread-protocol`, WVE-308, ADR 0047). TypeScript owns the v2 wire contract in `v2.ts` (WVE-311). Run `npm run generate --prefix durable` to update its Rust bindings and JSON Schema. The v1 reader and replay rules remain in Rust. No ACP dependency or I/O. See `docs/specs/wve-309-thread-v2.md` for the current contract and `docs/specs/wve-308-native-threads.md` for v1. |
| `host/` | The weave Host (`weave-host`, run as `weave daemon`): client connections, open threads and their agents, journals, permission policies, headless runs, the Host MCP server and its bridge, its connections to the Dispatcher it joined, which carries remote clients' to it (it listens for none itself, WVE-197), the tools services declare and the calls it passes them, and making a repository of its own with its first files for a client (`repos/init`), as the Dispatcher makes a Bot's home (WVE-178). No UI. Read `host/AGENTS.md`. |
| `agents/` | Which agents there are and how to launch them (`weave-agents`): config, presets, the ACP registry, the login shell's environment, `weave agents update`. Read `agents/AGENTS.md`. |
| `durable/` | Strict TypeScript for the native Pi Durable Thread authority, local and Durable Object execution (ADR 0047, WVE-309). Pi entries form the journal. Pi owns the queue and stores Weave approvals. Run `npm run typecheck --prefix durable`. See `durable/native/README.md` for recovery and Dispatcher tests. The legacy ACP adapter (ADR 0045, WVE-291) still uses the Host's journal and queue until WVE-310. |
| `acp-core/` | ACP (`weave-acp-core`): agent launch, the ACP connection, client-side handlers, protocol trace. No UI. Read `acp-core/AGENTS.md`. |
| `coppermind/` | The portable Coppermind document library (`weave-coppermind`, ADR 0046). Reads and writes self-contained capture files. Keep UI, storage and networking in the callers. |
| `dispatcher/` | The Dispatcher (`weave-dispatcher`, run as `weave dispatcher`, ADR 0027): a client of the person's Hosts, as a service, that keeps triggers and Bots (WVE-118), each Bot on one Host, whose home that Host makes, and starts their work there, and keeps the person's Projects (WVE-189). It declares a Bot's tools on every Host, for its wake-ups and schedules and for making other Bots (WVE-178). Hosts join it and keep a connection open to it (ADR 0030); it never dials them, and carries the person's devices' connections to them (WVE-195). Its state is SQLite. Runs no agents. Read `dispatcher/AGENTS.md`. |
| `edge/` | The optional public webhook Worker (WVE-117). One SQLite-backed Durable Object per Dispatcher. See `edge/README.md` for local tests, deployment and recovery. |
| `remote/` | The server's end of remote access (`weave-remote`), which the Host and the Dispatcher share: the WebSocket, which the Dispatcher listens on and a Host serves over the connections it opens to it; the Dispatcher's turning it on with pairing and its Tailscale Serve entry, whose `Serve` a Host uses only to remove the one it made before WVE-197; pairing offers and signature checks; and the first requests on a Host's connection to the Dispatcher it joined. Each program keeps its own devices, and only the Dispatcher pairs any. |
| `host-client/` | A Rust client of the Host (`weave-host-client`): hello, typed requests, the Host's messages in order, opening threads; a WebSocket to the Dispatcher and device credentials, a Host's Secure Enclave key among them; and connections the Dispatcher carries to the person's Hosts (`carry`), the only way a client off a Host's computer reaches it; and the computer's own pairing with the Dispatcher (`paired`), which the CLI and the Mac's app share. |
| `cli/` | The `weave` binary and its subcommands (`weave-cli`), Host autostart and its launchd and systemd services included. Read `cli/AGENTS.md`. |
| `tui/` | The interactive terminal client (`weave-tui`): fullscreen transcript or inline viewport, chat state, composer, and in Rex a thread's transcript block over its composer block (WVE-258). Frozen again (ADR 0034, ADR 0039): new features go to the app, and the TUI takes only what keeps it building, passing its tests and working against the Host protocol. Read `tui/AGENTS.md`. |
| `fake-agent/` | A scripted ACP agent (`weave-fake-agent`) for tests and live runs. Read `fake-agent/AGENTS.md`. |
| `screen/` | The optional `weave-screen` helper on macOS 14 and later. The Host runs one process to share chosen windows or its dedicated Virtual Desktop. Read `screen/AGENTS.md` before working in it. |
| `fake-screen/` | A scripted screen helper for isolated Host and Dispatcher tests. It needs no display access. |
| `holder/` | The holder (`weave-holder`, ADR 0022): keeps one terminal's PTY, shell and screen alive for the Host, with libghostty-vt, which it builds with Zig at the commit `ghostty.toml` pins. Read `holder/AGENTS.md`. |
| `app/` | The weave app: a React client of the weave Host for the Mac, iPad and iPhone, in one Tauri shell (ADR 0032, ADR 0033, ADR 0039; WVE-91, WVE-204, WVE-221): `app/src-tauri`, a crate outside the Cargo workspace whose core links `weave-host-client`. It lists the person's Sessions under their Projects, which it adds and changes too (WVE-220), and shows each as tabs of Blocks, laid out from the document its Host keeps (ADR 0031, WVE-203), and their Bots above them, each opening as the Session at its home with its thread locked to the top left (WVE-178). It draws terminals in the page, with libghostty-vt built to WebAssembly at the holder's pin (WVE-205). Read `app/AGENTS.md` before working in it. |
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
`weave`, a standalone terminal client for ACP agents (Claude, Codex, Gemini or any ACP command),
and the weave Host it connects to. Work is tracked in WVE issues: read the live issue before
implementation. Each crate's own guide is the `AGENTS.md` in its directory.

### Boundaries

ADR 0047 selects Pi Durable as the sole target runtime. The ACP rules below
cover existing code until WVE-309 connects the native runtime and WVE-310
migrates consumers and retires ACP. Keep the native Thread contract independent
of the legacy Host payloads.

- weave speaks ACP v1 stable, as schema 1.17 has it, and implements it completely but for
  client system prompts (WVE-226). Session compaction and notices, stable since schema 1.11,
  are advertised by default and withheld per agent (`compaction = false`, `notices = false`);
  a notice goes to the clients attached then and isn't journaled (`thread/notice`, WVE-230).
  Two unstable RFDs are in scope too: subagent sessions (draft; `unstable_subagents`,
  advertised by default, `subagents = false`), and MCP-over-ACP (draft;
  `unstable_mcp_over_acp`), which carries the Host MCP server to agents that advertise
  `mcpCapabilities.acp`. The v2 draft and other unstable RFDs stay out of scope unless the
  issue changes.
- weave launches agents locally.
- Agents run in the weave Host (WVE-83, WVE-85; `weave daemon`), a per-user process the CLI
  starts on first use or launchd or systemd keeps running, so threads outlive the TUI: quitting,
  crashing or rebuilding it and reattaching (`--resume`, `--continue`) finds the thread,
  mid-turn if a turn is running. ACP runs only between the Host and its agents, one process
  per open thread. Clients speak the Host protocol (`docs/adr/0008-weave-daemon-is-the-host.md`,
  spec `docs/specs/wve-85-host-protocol.md`, types in `protocol/`), which carries ACP's
  content as its payload. `--no-daemon` (`[daemon] enabled = false`) runs the same Host
  in-process, so there is one code path. `weave agents smoke`, `login` and `logout` talk to
  agents directly. Triggers (schedules, webhooks) live in the Dispatcher (`dispatcher/`, ADR 0027),
  a separate program that starts work on the Hosts as a client of them, as a service, over the
  connection each Host that joined it keeps open (ADR 0030).
  Domain terms are in `CONTEXT.md`.

### Stack

Follow `openai/codex` `codex-rs/tui` for technology and structure: Rust 2024,
tokio, ratatui + crossterm, pulldown-cmark, syntect, insta/vt100 snapshot tests.
Codex is Apache-2.0; when adapting one of its modules, keep a header comment
naming the upstream path. The ACP layer is the official `agent-client-protocol`
crate, pinned exactly: a minor release may move the schema it pins and change what is
behind an `unstable_*` feature. The app's shell pins the same version
(`app/src-tauri/Cargo.toml`); move both together, following the SDK's `md/migration-v*.md`.

### SDK rules

The SDK runs one dispatch loop per connection, and `on_receive_*` handlers run
inside it. Never await a peer response (`block_task`) inside a handler, because
that deadlocks. Forward work to the event channel or `cx.spawn` it. Requests
whose completion must stay ordered with session updates use
`on_receiving_result`, as `AgentConnection::prompt` does.

A `Responder` dropped unanswered answers for itself, with an internal error, or
request-cancelled if the peer withdrew the request. Answer on every path instead: what waits
on the person (`acp-core/src/requests.rs`) answers `cancelled` when dropped.

ACP connections start from `Client.v1()` and `Agent.v1()`, with handles from
`agent_client_protocol::v1` and messages from `v1::schema`. The Host protocol's and the
Dispatcher's own roles start from `Builder::new(role)`, with the crate root's handles.

### Commands

Run from the repository root. `rust-toolchain.toml` pins 1.95.0. With Homebrew's rustup,
put `/opt/homebrew/opt/rustup/bin` on `PATH`.

```bash
cargo build
cargo test
cargo clippy --all-targets   # Codex's lint set; must be clean
cargo fmt
./target/debug/weave --agent claude                # interactive; or codex, gemini, a config agent
./target/debug/weave agents smoke --agent claude   # one headless turn
./target/debug/weave --no-daemon -- ./target/debug/weave-fake-agent   # scripted agent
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

- `acp-core/tests/conformance.rs` taps the wire between the client and the fake
  agent and must see every method in the schema crate's `AGENT_METHOD_NAMES`,
  `CLIENT_METHOD_NAMES` and `PROTOCOL_LEVEL_METHOD_NAMES`, all 14 `session/update` kinds
  and all 5 content block types; a second test checks gated methods never reach an agent
  that didn't advertise them. When the pinned schema adds a stable method, extend the fake
  agent until this passes again.
- `tui/src/render_snapshots.rs` holds an insta snapshot per update kind and per
  prompt. Review changes with `cargo insta review` (or `INSTA_UPDATE=always cargo test` and
  read the diff) and commit the `.snap` files.
- Live acceptance against real adapters is opt-in and uses their logins:
  `WEAVE_LIVE_AGENTS=claude,codex cargo test -p weave-acp-core --test live_agents -- --ignored --nocapture`.
- `--trace` writes the ACP SDK trace-viewer format; view it with
  `agent-client-protocol-trace-viewer trace.jsons` from the SDK repository.

### Conventions

- Clippy denies `unwrap`/`expect` outside tests. Use one `use` line per item.
- Never branch on which agent is connected. Anything read beyond what ACP defines (the
  shapes of `rawInput`, title wording, thought headings) lives in `tui/src/conventions.rs`,
  with the agents that use it and a fallback to the title; `_meta` extensions are advertised
  in `clientCapabilities._meta`, as the spec asks, and handled in `acp-core`.
- URL elicitations: show the full URL and its host, default to not opening, and open only
  on explicit consent. Never fetch the URL from the client.
- Preserve credentials: agents authenticate with their own CLI logins, and this
  project never reads or stores them.
