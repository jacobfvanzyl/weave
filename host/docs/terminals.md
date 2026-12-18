# Terminal ownership and streams

Terminals (ADR 0022, WVE-152, `terminals/`) are kept alive by an `Owner` outside the Host
(`owner.rs`): holders (`holder.rs`, `weave-holder` beside the Host's own binary, in
`DaemonPaths::terminals`). The seam is the holder protocol's messages
over bounded channels (`Wire`), so nothing above it knows which owner a terminal has, and a slow
reader holds its owner back rather than the Host buffering.

- **Starting holders:** `systemd-run --user` on Linux when the user's systemd answers, since the
  Host's `KillMode=mixed` unit would take a child with it; `weave-holder spawn` otherwise. The
  terminal environment goes in a 0600 env file the holder removes once read.
- **A terminal's environment:** include `WEAVE_TERMINAL`, the terminal's id, and
  `WEAVE_NVIM`, the socket its Neovim may listen on (`client::terminal_environment`, WVE-233).
  The Host makes the id, so it sets both in `Start::env`, and every owner's terminals have them.
  The sockets are `<id>.sock` in `DaemonPaths::nvim_sockets` (`nvim/` beside the Host's socket,
  0700, made when a terminal starts; `DaemonConfig::nvim_sockets`), short enough for a Unix
  socket's path, which `nvim::socket` checks. A socket goes with its terminal: `Terminals` calls
  its `Gone` hook as one ends, which `nvim::forget`s it, and starting a terminal sweeps those of
  terminals that ended while the Host was down (`nvim::sweep`).
- **Finding them again:** `Owner::find` keeps the records whose socket answers and prunes the
  rest, the first time terminals are asked for (`Terminals::ready`).
- **The service:** `Terminals` holds one control connection per terminal, subscribed to its
  events, and asks it `describe` again on Rex's change events, so `terminals/list` and its
  scope's watchers (`terminals/watch`, a continuous watch) stay current. A
  terminal's scope is the deepest worktree its directory is in, else the directory, symlinks
  resolved. `Shared::release` refuses a worktree while one of its terminals runs a command
  (OSC 133), and otherwise closes them.
- **The stream:** `terminals::stream` serves a terminal's stream (`weave-terminal`) to local
  clients on `terminals.sock` beside the Host's socket (`streams::serve_local`,
  `Daemon::serve_streams`, WVE-167, which screens' streams share), and on connections the Dispatcher carries for a
  device (`serve`, with the device), generic over its transport. It
  checks the ticket, connects to the owner afresh, attaches with a snapshot for the owner's codec
  or VT for another, with the history when the client asks, and relays frames, reading the owner
  only as fast as the client takes them, so the holder's 4 MiB resync handles a slow device; a
  client's `{"resync": {}}` asks the owner for one (`resync`). The size follows the stream that
  last typed (`Terminals::typed`, `resized`), and clipboard writes go to it alone.

Test with the fake owner in `tests/fake_owner` and real holders in `tests/terminals.rs`.
