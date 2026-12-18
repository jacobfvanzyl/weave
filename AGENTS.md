# Weave

Weave serves one person (ADR 0035). Read the nearest component guide before
editing. See the [component map](docs/agents/components.md) for ownership,
the [glossary](CONTEXT.md) for terminology and the [domain guide](docs/agents/domain.md)
before changing architecture. Dated research is historical evidence.

## Working agreements

- Preserve credentials, Host state, unrelated edits and remote deployments.
  Never read or store vendor CLI logins, commit secrets or edit installed
  dependencies directly. Repository cleanup leaves deployed services alone.
  Pass the configured Docker context explicitly.
- Tracked work needs a WVE issue in Personal Linear (`jacobfvanzyl`). Use
  the [pinned CLI](docs/agents/issue-tracker.md) and [triage labels](docs/agents/triage-labels.md).
  Read the live issue before implementation. “Pick up WVE-NN” means agree
  on a short plan first. Cover the user commands, agent and client behaviour,
  open questions and recommendations. Research can proceed meanwhile.
- Move the issue as work progresses through In Progress, In Review, Done or
  Canceled. Read back changes, update the thread title and report the move.
  Use the tracker's actual state.
- Commit and push on `main` unless asked for a branch. Make one commit per
  logical change with the WVE ID in its subject. Fetch first and push only
  if `origin/main` hasn't diverged. Ask before rewriting published history.

## Boundaries

- Pi Durable owns native Threads, journals, queues and approvals (ADR 0047).
  A Bot names a Thread. A Session holds a layout. The [Dispatcher](dispatcher/AGENTS.md)
  owns triggers and routes v2 submissions. Never fall back to a Host agent.
- The [Host](host/AGENTS.md) serves machine resources. Devices pair with the
  Dispatcher. Keep the native Thread contract independent of Host payloads.
- Register typed machine methods in `protocol/` and keep schemas, snapshots
  and app types in sync. For [operations](protocol/api/README.md) or
  [Thread v2](docs/specs/wve-309-thread-v2.md), change the TypeScript source
  and run `npm run generate --prefix durable`.
- The [app](app/AGENTS.md) uses React and Tauri on Mac, iPad and iPhone.
  Its Rust shell has a separate lockfile. The [trackpad](trackpad/AGENTS.md)
  is independent. Consult [Screen](screen/AGENTS.md) for capture or input and
  [Holder](holder/AGENTS.md) for terminal lifetime and the Ghostty pin.

## SDK rules

Handlers run synchronously in arrival order. Forward work to the event
channel or use `cx.spawn` for asynchronous work. Send a watch response
before releasing the lock that lets its first change through.

A `Responder` dropped unanswered answers for itself, with an internal error, or
request-cancelled if the peer withdrew the request. Answer on every path.
The Host protocol and Dispatcher roles start from `Builder::new(role)`.

Use Rust 2024, Tokio and insta snapshots. One import per line. Clippy
denies `unwrap` and `expect` outside tests. For URL elicitations show the
full URL and host. Only open on explicit consent. Never fetch from the client.

## Commands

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

Run both Node and Worker suites for Thread changes. Review help snapshots
for [CLI changes](cli/AGENTS.md). Verify platform code on Linux x86_64 and
aarch64 as appropriate. Before installing, testing Linux or clearing build
artifacts, read [builds and installation](docs/agents/builds.md). Run
`scripts/sweep-build` after debug builds. Preserve `target/release`.
