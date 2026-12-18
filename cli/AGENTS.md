# Weave CLI

Read the [root guide](../AGENTS.md). Bare `weave` shows status. Use
`cli/src/snapshots/` for the current command list. Top-level commands
live in `src/commands/`. Keep arguments and default stderr logging beside
each command, dispatch in `main.rs` and share connection and service code
in `src/`.

## Verification

- Run `cargo test -p weave-cli` from the root. Test the binary with
  isolated Hosts and Dispatchers. Keep CLI help under snapshot review.
  After intentional changes run `INSTA_UPDATE=always cargo test -p weave-cli --bin weave`
  and inspect the diff.
- Change the [operation catalog](../protocol/api/README.md) in
  `protocol/api/operations.ts` and run `npm run generate --prefix durable`.
  Keep discovery, generated bindings and `weave api call` consistent.
  Run both native suites for Thread changes.
- Keep machine-readable stdout clean. Use protocol types for JSON.
  Preserve `src/exit.rs` semantics for scripts. Exit 0 means success,
  1 general failure, 2 invalid arguments, 3 unreachable Host, 4 turn
  failure, 5 cancellation, 6 stopped short, 7 waiting on a person,
  8 timeout. Timing out a wait leaves the turn running.

## Operations and services

- Route `weave thread`, `weave run` and `weave bots` through the Dispatcher.
  A Bot names one native Pi Thread. See `src/commands/api/jobs.rs` for
  run and Bot operations. Keep queueing, decisions and receipts on v2.
  Never fall back to a Host agent. Pass schedule and rule targets
  (`--bot NAME` or `--thread ID`) to the Dispatcher for resolution.
- Resolve Project paths on the requested Host. Never silently choose
  another Host. Keep cached listings separate from dev state. Preserve
  worktrunk's `pre-remove` refusal when `worktrees/release` fails.
- For installs and restarts read [the build guide](../docs/agents/builds.md).
  Use the installed service manager when present. Keep the launchd
  binary outside protected user directories. Preserve live shells.
  Isolate dev Dispatchers with `WEAVE_DISPATCHER_DIR` and loopback URLs.
- Pair devices with the Dispatcher. Keep pairing codes private. Only
  the local control socket may request screen permissions. See
  [Screen](../screen/AGENTS.md) before testing the helper.

## Credentials

Read secrets from a file or `ask::secret` without echo. Never accept
secret values in arguments, print them, or include them in traces.
Keep cloud tokens in the Dispatcher's encrypted store. Unlock temporarily
by default. Only explicit local opt-in may retain access across restarts.
Use the private credential socket for Git.

`weave connections` and `weave rules` (WVE-146, WVE-283) use `commands/ingress.rs`.
Read signing keys from a file or `ask::secret` and API tokens from files. Send them
only over the local Dispatcher socket. Diagnostic reports contain no key or event body.

`weave credentials apns --team-id TEAM --key-id KEY --file PATH` and
`weave credentials remove-apns` (WVE-280) use only the local Dispatcher's socket.
Never take an Apple private key as an argument or print it.

`weave dotfiles` (`commands/dotfiles.rs`; ADR 0037, WVE-243) manages the dotfiles repository the
Dispatcher pulls from git and syncs across Hosts: `status` (the default, showing repo/commit and
each Host's mode, commit, linked/conflict counts, or local authoring state), `set <repo>`
(`--branch`, `--git-credential`, `--clear-git-credential`, `--poll`), `sync`, `clear`, and
`host <host> --mode auto|sync|local|off`, all supporting `--json`.
