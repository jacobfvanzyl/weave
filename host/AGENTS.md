# Weave Host

Read the [root guide](../AGENTS.md). The Host serves machine resources.
Pi Durable owns native Threads. The Dispatcher routes Thread v2 requests
there directly. Check `src/client.rs` for the current handlers,
`src/config.rs` for machine settings and `src/operations.rs` for operations.

## Verification

Run `cargo test -p weave-host` at the root. Exercise changed boundary
conditions through real clients with isolated state, fake owners and test
keys. Run the Dispatcher's joins and carry tests for cross-process changes.
Keep tests away from real SSH configuration, Git credentials, Tailscale
Serve, installed helpers, live windows and the user's Host. Inject the SSH
resolver and isolate Git configuration. Keep protocol schemas in sync.

## Authentication

- Read [identity and carry](docs/connections.md) for handshake, revocation
  and legacy Serve cleanup. Clients say `host/hello` first. Local clients
  use a private Unix socket. Devices pair with the Dispatcher. The Host
  opens its own outbound connections. Reject a missing or wrong signature
  before serving anything. Bind every stream ticket to its device.
- Preserve the `FOR_SERVICES` allowlist and local-only control methods.
  Only the joined Dispatcher can sync credentials and dotfiles. Carried
  device connections have a different role. Close them on revocation.
- Treat `credentials/sync` as replacement. Drop missing and expired
  credentials. Scope Git access to the exact HTTPS remote with
  `credential.useHttpPath`. Keep the credential socket private (0600,
  peer UID checked). Keep secrets out of config, process environments,
  logs, traces, status and client responses. Preserve sealed storage.
- Read [dotfiles sync](docs/dotfiles.md) before changing link ownership,
  home path checks, permissions or local checkout detection.

## Machine resources

- Keep blocking filesystem and Git work off the dispatch loop. Preserve
  symlink names in directory listings. Keep repository inspection
  noninteractive, redact credentials and resolve remote aliases through
  `src/remotes.rs`. Never remove worktrees on the Host's own initiative.
  Recheck busy terminals before release. Create initial repository files
  exclusively and commit only those files when identity is configured.
- Sessions are client-created, directory-scoped layout documents.
  Preserve unknown layout data, explicit membership and atomic replacement.
  A native Thread is independent of Session lifetime. Lock Sessions before
  screens, the registry and terminal state. Never call back into Sessions
  while holding those locks.
- Read [terminal ownership](docs/terminals.md) for holder startup, sockets,
  reconnect and stream changes. Protect running shells across Host restarts.
  Keep queues bounded and send clipboard writes only to the typing client.
- Read [screen ownership](docs/screens.md) and the [helper guide](../screen/AGENTS.md)
  before changing window assignments, stream teardown or control. Start
  view-only. Only explicit local requests may prompt for permissions.
  Never launch a second copy of a serving helper, even to list windows.
