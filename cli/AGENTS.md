# cli

The `weave` binary and its subcommands (`weave-cli`), Host autostart and the launchd and systemd
services included. Read the root `AGENTS.md` first; its Commands section builds and runs it.

Bare `weave` runs the TUI, which is no longer developed (ADR 0034, restored by ADR 0039): keep
its command line working, and add nothing to it. The subcommands and `weave run` are developed as
before.

Each top-level command is a module of `src/commands/`, named for what the person manages
(`threads`, `agents`, `daemon`, …), with its arguments, its `command` and `LOG`, the level it logs
to stderr at by default; `main.rs` holds the TUI's command line and one line per command. What
several commands use stays in `src/`: reaching the Host (`host.rs`) and the Dispatcher
(`dispatcher.rs`), the argument groups (`args.rs`), waiting for a turn (`turn.rs`), exit statuses
(`exit.rs`), services (`service.rs`), starting a server in the background (`background.rs`) and
SSH (`ssh.rs`). A command uses another's module only for what's that command's own, as
`dispatcher connect` reads what `pair --json` prints. `src/snapshots/` holds every command's
`--help` (`main.rs`'s `every_command_says_what_it_does`), so a change to the command line shows in
review: run `INSTA_UPDATE=always cargo test -p weave-cli --bin weave` and read the diff.

A command that manages a kind of thing (`threads`, `agents`, `schedules`, `hosts`, `devices`,
`projects`, `bots`) lists them when given no subcommand, as `list` does; `daemon` and
`dispatcher` say how they are,
as `status` does. Commands keep the names they had before WVE-188 as hidden ones, since some are
in what other programs say and run: `weave login` and `logout` (`agents login` and `logout`),
which Hosts' sign-in errors and the app's messages gave; and `weave terminal` (`terminals`),
which panes the TUI opened in Rex run. `weave sessions` no longer runs `threads`: "session" names
ADR 0031's Sessions (WVE-200). Nor do `weave dispatcher pair` and `weave dispatcher devices` run
anything: `weave pair` and `weave devices`, which paired devices with the Host until it stopped
taking them, are the Dispatcher's (WVE-197). `main.rs`'s
`commands_answer_to_their_earlier_names` keeps them parsing; a rename adds one there.

`weave screens` and `weave screens permissions` report the local Host's Screen Recording and
Accessibility status (WVE-276). They use the local control socket, never a carried connection.
Only `weave screens permissions --request` asks macOS for access. Running the helper separately
would see the terminal's permissions and could interrupt the Host's streams.

Clients name agents by id, so `-- <command>` works only with `--no-daemon` (the in-process
Host is given it as agent `command`); for the shared Host, define the agent under
`[agents.<id>]`, as `[agents.fake] command = "…/weave-fake-agent"`. Likewise `--no-fs` and
`--no-terminal` apply in-process; for the shared Host set `fs`/`terminal` under the agent.
`--resume [ID]` opens a thread (or the picker, also on Ctrl+R in the TUI), `--continue` the
latest one here (of the agent last used here, `cli/src/recent.rs`, unless `--agent` or `--`
names one), and `--add-dir` adds workspace roots. Ctrl+D on an empty composer leaves the TUI
with a turn still running in the Host. `weave agents login` and `logout` manage sign-in
directly; when the agent answers `auth_required` at startup, `weave` offers its methods and
signs in through the Host (`agents/authenticate`, or `agents/terminalSignIn` and the command
run in this terminal), then retries.
Agents and MCP servers come from `~/.config/weave/config.toml` (read from `tui.toml` while only
that exists; see `../agents/src/config.rs`), whose `[tui]` and `[daemon]` are the CLI's
(`src/config.rs`), as is `[rex]`. A `[remote]` left from when the Host took remote clients
itself does nothing (WVE-197): `weave daemon run` logs, and `weave daemon status` says, that it
should go, and it's read only for where the Host's old Tailscale Serve entry forwarded
(`daemon::former_serve`), so the Host removes that one.

`weave terminals attach <id>` (`src/commands/terminals.rs`, WVE-167) shows one of the Host's
terminals in the terminal it runs in, as the TUI's Rex panes do: the stream on the Host's `terminals.sock`,
its VT restore with history and the output to stdout through `terminals/filter.rs`, which leaves
out queries the holder answers, OSC 52, 9 and 777, and kitty graphics, byte for byte otherwise
and across chunks, and stdin back as input, read on a thread of its own so the process can exit.
While another device's size holds it draws nothing and says so, and typing takes the size back
with a `resync`. With `[rex] open_threads = true`, `weave daemon run` runs
`src/rex_threads.rs` beside the Host (ADR 0025): an in-process client that watches every thread,
connected through `Daemon::connect_beside` so it doesn't keep an idle Host running,
and gives the ones a paired device opens a tab in this computer's Rex, running `weave --resume
<id>` in the Rex session named for the thread's repository, kept in `rex-threads.json` beside the
journals.

```bash
./target/debug/weave run --approve read,edit "fix the tests" --agent <id>   # headless, in the Host
./target/debug/weave run --detach "…"     # leave it running; prints the thread id
./target/debug/weave run --continue "…"   # or --resume <id>, as the TUI names threads
./target/debug/weave threads              # open in the Host; also read, prompt, steer, cancel, close <id>
./target/debug/weave threads prompt <id> "address the review"   # or pipe it in; steer joins a running turn
./target/debug/weave threads prompt <id> --wait --timeout 10m "…"   # and wait for the reply
./target/debug/weave threads follow <id> --turn <turn>   # wait for that turn, as prompt or run --detach named it
./target/debug/weave threads watch        # every thread as it changes, as JSON lines
./target/debug/weave daemon               # its status; also start, stop, restart, run (foreground), install, uninstall
./target/debug/weave pair                 # where the Dispatcher runs: a QR code and code a device pairs with it with
./target/debug/weave devices              # the Dispatcher's paired devices; also revoke <id>
./target/debug/weave agents update --dry-run   # newer agent adapters; without --dry-run, check and use them
./target/debug/weave worktrees install-hook    # have worktrunk ask the Host before removing a worktree
./target/debug/weave dispatcher           # its status; also start, stop, restart, run, install, uninstall
./target/debug/weave dispatcher connect homelab   # pair this computer with the Dispatcher there, over SSH, and offer to have its Host join
./target/debug/weave hosts add studio     # have studio's Host join the Dispatcher, over SSH
./target/debug/weave schedules            # the Dispatcher's schedules; also add, pause, run, occurrences
./target/debug/weave schedules add later --bot odin --at "2026-11-12 09:00" -- "check the deploy"   # once, prompting a Bot
./target/debug/weave connections [--json] # connection health and queue counts
./target/debug/weave edge status           # last public queue snapshot, with route confirmation
./target/debug/weave rules history         # webhook outcomes and attempts
./target/debug/weave inbox [--json]       # enabled requests and notices, newest first, without private reasons
./target/debug/weave bots                 # the Dispatcher's Bots; also add, show, update, remove, send, new-thread
./target/debug/weave bots add odin --agent claude --approve read --job "keep my week in order"   # a Bot on this computer's Host, which makes its home in ~/bots/odin
./target/debug/weave bots send odin "what's on today?"   # into its thread, or starting its first
./target/debug/weave projects             # the Dispatcher's Projects; also add, show, rename, update, remove
./target/debug/weave projects add --host homelab ~/code/odin   # register a directory there
./target/debug/weave --project odin --host homelab   # the TUI in odin's location on homelab
```

`weave projects` (`src/commands/projects.rs`, WVE-189, ADR 0031) manages the Projects the
Dispatcher keeps; what other commands use of them is in `src/projects.rs`. `add` asks the Host the
directory is on, this computer's or `--host`'s through the Dispatcher, where it lies in git
(`worktrees/list`; `not_a_repository` makes a `directory` Project), with `~/…` resolved there by
`files/list`'s `home`, and sends the Dispatcher the primary worktree, kind and remote. A clone
whose remote matches a Project with no location on that Host is offered to it when `ask::can`,
and otherwise refused with how to say `--to` or `--name`. Every listing it gets (`projects::list`,
and after each change) is kept in `$XDG_STATE_HOME/weave/client/projects.json`, which a command
goes by, saying how old it is on stderr, when the Dispatcher doesn't answer; with
`$WEAVE_DISPATCHER_DIR` set nothing is kept. `--project` on `weave`, `weave run` and `weave
schedules add` is `projects::directory`: the Project's location on `--host`'s Host, or this
computer's (`weave_host::own_id`, from its directory) without it, set with
`WorkspaceArgs::in_project`, which `cwd` and `cwd_on` give in place of `--cwd`; it never falls
back to another Host. `weave threads list --project` filters with
`weave_host_protocol::projects::containing` and the Host's id from its hello.

`weave bots` (`src/commands/bots.rs`, WVE-118, ADR 0028) manages the Bots the Dispatcher keeps,
each subcommand only with a Dispatcher whose hello offers `bots` (`dispatcher::require`, which
says an older one needs updating). `add` needs `bots_home` too (WVE-178): the Dispatcher has
the Bot's Host make its home with `repos/init`, on this computer's Host or another's alike, and
refuses a name taken before anything is made, so the CLI makes nothing itself and checks no name
first. It finds the Bot's Host in `hosts/list`, this computer's (`weave_host::own_id`) without
`--host`; `--home` is sent as given, whole or `~/…`, one relative to this directory made whole
for this computer's Host (`home_here`) and refused for another's (`args::directory_on`), or not
at all for the Dispatcher's `~/bots/<name>`; `--job` goes in the home's first `AGENTS.md`.
`bots/home.rs` only says what making the home did (`said`, from `bots/add`'s `home`), before the
Bot, on stderr with `--json`. The Host refuses a home inside another repository, and leaves what
was there as it was. `list` and `show` say which Bot made one that a Bot made (`made_by`), and
`show` asks `schedules/list` for the Bot's alone, filtering again for a Dispatcher that ignores
`bot`. Its policy defaults to `Unapproved::Ask` for what `--approve` leaves out.
`bots add/update --otherwise ask|reject|wait` sets that choice for future threads. On a
Dispatcher with `wait_for_person` a change to either field keeps the other (WVE-281). `send` reads its prompt
before it asks the Dispatcher, and says where the prompt went (`sent_to`).
`weave schedules add --bot` names a Bot in place of `--host`, `--agent`, `--cwd`, `--project`,
`--thread`, `--mode`, `--approve`, `--otherwise` and `--allow-overlap`, which clap refuses beside it, and `--at`
a one-off in place of `--cron` (an `ArgGroup` wants one), read by `clock::parse_time` in
`--zone` or this computer's zone, which it sends as the schedule's; both need `bots` too.
`tests/dispatcher.rs` runs both against a Dispatcher in the test, with a Bot here and one on
another computer's Host, each Host making its home, and checks a home keeps what was there, takes
a directory relative to this one, and is refused inside another repository.

`--host <id or name>` on `weave`, `weave threads` and `weave run` reaches another of the person's
Hosts through the Dispatcher (WVE-195, ADR 0030): `host::Target::Carried`, a `Carry` through the
Dispatcher running from this computer's Dispatcher directory if its socket answers, otherwise the
one this computer is paired with (`paired::key`), and with neither it says to run `weave dispatcher
connect`. The Host this computer runs, named by its id or the name the Dispatcher calls it
(`weave_host::known_as`, read from its directory), is reached over its socket instead. It opens
the connection with `weave_host_client::carry`, which `Carry::connect` maps to exit statuses (3
while the Dispatcher or the Host can't be reached). A new thread's directory there is this one's
counterpart under the home, `~/…` (`WorkspaceArgs::cwd_on`, `additional_directories_on`), and an
error outside the home; `--cwd` names a directory there, one under this computer's home (as a
shell expands `~/…`) the same path under the home there. `start::choose` reads a resumed
thread's agent and directory from that Host (`threads/get`). An agent that needs signing in
there says to run `weave agents login` on that computer. Waiting for a turn and the TUI reach the
Host again through the Dispatcher (`host::Again`, `Host::reconnector`), and the TUI's status line
names the Host (`Connected::host`); its directories aren't this computer's to remember
(`recent.rs`) or report to the terminal, and its terminals don't open in Rex panes. `tests/dispatcher.rs`
runs `weave run --host` and `weave threads --host` against a Host joined to a Dispatcher in the
test, as on another computer.

`weave threads` (`src/commands/threads.rs`) acts on any thread without attaching,
as Rex's CLI does on its blocks, so scripts and agents' shells compose threads (ADR 0023):
`read` gives how a thread lists and its latest turn on stderr and the agent's last message on
stdout (`--json` for `threads/get`; `--turn` for a turn other than the latest), `prompt` is
`queue/add`, and `steer` is `turn/steer`, failing when no turn runs. Their turns' origin is the
CLI's, a client's, so no thread hears how they end, even when an agent ran it; an agent's Host
tools do that. `list --activity` lists the threads idle, running or waiting. `watch` prints
`threads/watch` as JSON lines, and `follow` observes an open thread (`thread/attach` with
`observe`): it isn't one of its clients, so it keeps no thread open and closes none, and prints
what happens after `--after`, or from now, as `run` prints; `--until-turn-ends` exits with that
turn's status. A turn goes by its prompt's id (the protocol's turn ids): `prompt` names it, as
`run --detach` does, and `follow --turn <id>` prints that turn from its start to its end, at once
for one that has ended; `prompt --wait` is `prompt` and then that.

Waiting for a turn (`cli/src/turn.rs`: `follow --until-turn-ends` or `--turn`, `prompt --wait`,
`run`) borrows from A2A (`docs/research/a2a-and-agents-controlling-threads.md`): it stops when
the turn waits on a person, a permission request or a question, since a script or an agent's
shell can't answer it, unless `--keep-waiting`; and at `--timeout`. Either way the turn goes on,
the thread stays open, and stderr says how to follow it again. `--key` on `prompt` and `run` is
the request key, so a retry after a dropped connection starts nothing twice and waits for the
same turn; a `run` repeated after its thread closed exits as its turn went. A shared Host that
goes away is waited for, up to a minute (`turn::Link`), and the thread followed again from the
last event seen; an interrupted turn the thread continues is followed into its continuation, as
one turn (WVE-168). `follow` without a turn moves on to a thread's successor, from its start, and
`threads set-successor` names one. `threads label` adds and takes off labels, `threads list --label` and
`run --label` find and give them (WVE-173).

What a command reports, it prints with `--json` as the Host protocol's own types, so scripts
follow the protocol's versioning rather than a shape kept for the CLI: `daemon status`
(`host/status`'s `HostStatus`; nothing on stdout when the Host isn't running, and the service's
notes on stderr), `threads list` (`ThreadListing`s), `threads read` (`threads/get`), `threads
prompt` (`queue/add`, whose `queuedId` is the turn's id) and `steer` (`turn/steer`), `devices`
(the Dispatcher's `Device`s), `projects` (its `Project`s; `remove`, `Empty`), `bots` (its
`Bot`s; `send`, `SentToBot`; `remove`, `Empty`), `run --detach` (`thread/run`), and `run` and
`prompt --wait`, whose
thread's journal events (`thread/event`) stream as JSON lines. CLI tests check each parses as the
type it claims (`tests/json.rs`; `devices`, `projects` and `bots` in `tests/dispatcher.rs`).

The exit status tells a script how a command went (`cli/src/exit.rs`, WVE-108): 0, it worked, or
the turn ended (`end_turn`); 1, any other error; 2, arguments clap refused; 3, the weave Host
couldn't be reached: not running, for a command that never starts one (`threads read`, `daemon
status`), didn't start, or went away; 4, the turn failed, was interrupted by the Host stopping, or its thread closed under it; 5, the
turn was cancelled; 6, it stopped short otherwise (a token limit, a refusal, too many model
requests); 7, the turn waits on a person; 8, waiting timed out. `threads list` with no Host lists
none and exits 0. How the turn went is in the status on purpose, though the A2A CLI keeps a
task's outcome out of its exit codes (and uses 4 for sign-in, 5 for timeouts): scripts and agents
composing threads branch on it, and 3 alone says the Host wasn't reached. Keep it so. An error that exits other than 1
is made with `exit::fail` or `exit::unreachable`, which keep its message and causes. CLI tests
(`tests/`) run `weave` against a Host inside the test (`tests/support`), with the fake agent
in-process, whose `stop <reason>` and `fail` scripts end turns each way.

`weave worktrees pre-remove` is worktrunk's `pre-remove` hook (`src/commands/worktrees.rs`): run in the
worktree being removed, it asks a running Host for `worktrees/release` and exits non-zero while a
thread there runs a turn or waits on the person, which stops `wt remove`, `wt merge` and `wt step
prune`; with no Host running it passes. `install-hook` adds it to worktrunk's user config
(`$XDG_CONFIG_HOME/worktrunk/config.toml`, else `~/.config/worktrunk/`) only when run, leaving the
rest of the file as written.

`--resume <id>` reopens a thread with the agent and directory its journal records,
overriding `--agent` and `--cwd` (`start::choose`); the Host refuses to attach a thread to
another agent (`wrong_agent`). `threads/list` with an agent leads with the Host's threads
of that agent in the directory, open ones and then ones a stopped Host left open within the
idle grace of their last activity (its index of journals, `Registry::known`), each listing
saying its state, activity, clients and whether it's headless, which the TUI's picker shows
as badges and `--continue` uses to pass over headless runs; without an agent it lists the
Host's threads across agents. Thread state carries the thread's directory, which the TUI
adopts.

Commands share their argument groups (`cli/src/args.rs`): `AgentArgs` (which agent, its
config and trace) everywhere an agent is involved, `WorkspaceArgs` where a thread is,
`ThreadArgs` (`--resume`, `--continue`) where one is reopened, and `ApproveArgs`
(`--approve <kinds>|all`) where a turn runs headless. For new threads `run` and `schedules add`
default to `--otherwise reject`. `--otherwise wait` lets the Host hold each remaining request
for up to 30 minutes through detachment (WVE-281), independently of the CLI's own wait. `weave run --mode` starts its new thread in a mode other than the agent's
configured one, which otherwise applies and may approve for itself what `--approve` doesn't
(ADR 0026); the Host's notices, such as a tool the policy rejected and the `--approve` for it,
go to stderr as they come. Prompts are positional, before the `--` agent command.

`weave daemon install` runs the Host as a service from the binary it's run from
(`cli/src/service.rs`, which picks the manager): a launchd user agent on macOS
(`service/launchd.rs`), whose binary can't be in `~/Documents`, `~/Desktop` or `~/Downloads`
(macOS keeps launchd's processes out of them; install a copy such as `~/.local/bin/weave`), and
a systemd user service on Linux (`service/systemd.rs`, `weave-host.service`), which turns
lingering on so the Host runs from boot and after the person logs out of SSH. While it's
installed, clients never start a Host and `start`/`stop`/`restart` use `launchctl` or `systemctl
--user` (a restart is one systemd job, so an agent inside the Host can ask for it); `uninstall`
removes it. `weave daemon stop` and `restart` drain the Host first (`host::drain`,
`host/drain`): they say how many turns they wait for and wait up to 5 minutes, unless `--now`
or Ctrl+C; run by an agent, they leave its own turn out (`WEAVE_AGENT_PROCESS`), and they keep
the drain's connection open until the Host has stopped. `weave daemon run` drains on its first
SIGTERM or SIGINT and stops at once on a second; the systemd unit gives it 330 seconds.
`weave daemon status` adds what may stop a systemd service running when expected
(`service::notes`: lingering off, a user manager given less time to stop than the unit), a
`[remote]` left in the config, and the Tailscale Serve entry the Host made for remote clients
before WVE-197 while it couldn't remove it (`HostStatus::serve_entry`), with the command that
does, `sudo tailscale serve --https=7341 off`. A Linux
Host is set up over SSH, with no terminal needed but for an agent's own sign-in (`ssh -t host
weave agents login --agent claude`, which prints a code to paste). A Host there needs no
Tailscale Serve entry, as it dials out to the Dispatcher; `weave pair` where the Dispatcher runs
on Linux needs `sudo tailscale set --operator=$USER` once for the Dispatcher's entry, or root
while another program's entry serves a Unix socket, and says so. A command run over SSH without a
terminal doesn't read `~/.profile` on Debian or Ubuntu, so `ssh host weave …` finds weave only on
the system's `PATH`: link it into `/usr/local/bin`, or name it by path. On macOS, zsh reads only
`~/.zshenv` for it, so put `~/.local/bin` on `PATH` there. `daemon install`, and `daemon status`
with a service installed, say so when the login shell, run as sshd runs a command, doesn't find
weave (`service::ssh_note`). With no terminal nothing prompts: `weave agents login` then needs
`--method`, and names the methods, and a sign-in that runs in a terminal says to use `ssh -t`. `weave daemon restart` picks up a rebuilt binary (the TUI needs no restart, as long as
`weave_host_protocol::PROTOCOL_VERSION` is one it speaks); threads it had open resume when
reattached. The Host captures the login shell's environment when it starts, so restart it
after changing your shell's. When the shell is too slow then, as right after login, the Host
keeps trying in the background and agents started after a try succeeds get it
(`LiveEnvironment`, WVE-244); `weave daemon status` says it's retrying, with the last error. It runs that shell, an interactive one, in a session of its own
without a terminal, and a Host started in the background has a session of its own too: an
interactive shell's job control otherwise takes over the terminal that started the Host
(WVE-154). Set `WEAVE_DAEMON_DIR` to run a dev Host (socket, lock, log,
journals and traces) beside the installed one; its log is `daemon.log` there, and with
`XDG_CONFIG_HOME` it reads a config of its own. Builds without debug info
(`CARGO_PROFILE_DEV_DEBUG=0`) keep `target/` small on a full disk.

`weave dispatcher` manages the Dispatcher as `daemon` manages the Host
(`src/commands/dispatcher.rs`). Once `install` has launchd or systemd run it, `start`, `stop` and
`restart` go through the manager. Only the systemd Dispatcher unit enables descriptor
storage (WVE-298). Take inherited state before creating threads or child processes. Only
a local `credentials unlock --remember-until-reboot` opts in. Without a service installed,
`start` runs `weave dispatcher run` in the background
(`background.rs`, logging to `dispatcher.log`) and waits for it to answer, and `stop` sends SIGTERM
to whatever listens on its socket (`weave_host::socket::terminate_listener`). It keeps its work as it
goes, so stopping drains nothing. `run --listen <loopback address> --url <url>` puts its
WebSocket elsewhere and leaves Tailscale Serve alone, for a development Dispatcher such as the
app's tests run (`app/src/host/testing/dev-dispatcher.ts`). `weave hosts`, `weave schedules` and
`weave bots` ask it over its socket (`src/dispatcher.rs`), or, when none runs here, the one this
computer is paired with, over its WebSocket (WVE-176): `weave dispatcher connect <computer>`
runs `weave pair --json` there over SSH (`src/ssh.rs`, which `WEAVE_SSH` stands in for in tests),
or takes the URL and code, pairs with a new device key (`DeviceKey::kept`, in the Secure Enclave on
a Mac that has one) and keeps the pairing in `$XDG_STATE_HOME/weave/client` (`src/paired.rs`, 0600;
`disconnect` removes it). Then it offers to have this computer's Host join the Dispatcher
(`hosts::join_from`: a `hosts/offer` code handed to the Host's `dispatcher/join`, which `weave
hosts add` with no computer runs too, over the Dispatcher's `hosts.sock` when it runs here),
asking at a terminal unless `--host` or `--no-host` answers. `weave hosts add studio` gets a code
and runs `weave hosts add <url> <code> --json` there over SSH; `weave hosts add --code` prints a
URL and code for that on a computer SSH doesn't reach (ADR 0030, WVE-194). `$WEAVE_DISPATCHER_DIR` set means only that Dispatcher, so a dev one
never reaches the person's own. On a paired computer `run`, `start`, `restart` and `install`
refuse, and `weave pair` and `weave devices` (`src/commands/devices.rs`), which only the
Dispatcher's computer may ask, say where it runs. `tests/dispatcher.rs` pairs `weave` with a Dispatcher in the test, over a fake Serve, and
has a Host in the test join it each of those ways.

Both run against a real agent and its existing login. `--log-file <file>` captures the
TUI's diagnostics; agent stderr goes to the Host's log (to `--log-file` with
`--no-daemon`). `--trace <file>` writes every protocol line as JSONL for `smoke`, `login` and `--no-daemon`;
through the shared Host, `--trace` has the Host write it in its `traces/` and say where. With
`smoke`, `RUST_LOG=agent_stderr=debug` shows agent stderr. Traces contain prompts and
agent output, so keep them out of the repository.

`weave hosts` includes cloud machine subcommands (`commands/hosts/machines.rs`; ADR 0036,
WVE-238, WVE-239): `launch --name <name>`, `machines` (`machines config` shows or updates the
Dispatcher's non-secret Fly/Tailscale settings), and `destroy <machine>`. All three talk to the
Dispatcher's `machines/*` API — no provider tokens or Tailscale secrets are read from the CLI's
environment; they live in `weave credentials` (`fly` and `tailscale` by default).
`scripts/host-image/build` builds and pushes the Host container image.


`weave connections` and `weave rules` (WVE-146, WVE-283) use `commands/ingress.rs`.
Read signing keys from a file or `ask::secret` and API tokens from files. Send them
only over the local Dispatcher socket. Diagnostic reports contain no key or event body.

`weave credentials apns --team-id TEAM --key-id KEY --file PATH` and
`weave credentials remove-apns` (WVE-280) use only the local Dispatcher's socket.
Never take an Apple private key as an argument or print it.

`weave credentials` (`commands/credentials.rs`; ADR 0036, WVE-239) manages what the Dispatcher
keeps encrypted: `unlock` (which sets the passphrase the first time), `lock`, `login` (runs
`claude auth login` or `codex login` in a private temporary directory and sends the resulting
sign-in to the Dispatcher), `renew` (renews one or all sign-ins now), `set`, `remove` and the
default `list` (showing expiry and any renewal error). A passphrase or a value is read by
`ask::secret`, with nothing echoed at a terminal and one line of standard input otherwise, or
from `--file`; none is ever an argument, and nothing prints one. `weave dispatcher run`
captures the login shell's environment so the Dispatcher finds `claude` and `codex` on `PATH`
when run as a service, and keeps trying as the Host does when it couldn't at startup (WVE-244). `weave projects add --git-credential <name>` and `weave projects update
<project> --git-credential <name>` / `--clear-git-credential` attach or detach a token
credential on a git Project; `weave daemon run` serves `git-credentials.sock`, and the hidden
`weave git-credential` subcommand answers git's credential helper protocol from it.

`weave dotfiles` (`commands/dotfiles.rs`; ADR 0037, WVE-243) manages the dotfiles repository the
Dispatcher pulls from git and syncs across Hosts: `status` (the default, showing repo/commit and
each Host's mode, commit, linked/conflict counts, or local authoring state), `set <repo>`
(`--branch`, `--git-credential`, `--clear-git-credential`, `--poll`), `sync`, `clear`, and
`host <host> --mode auto|sync|local|off`, all supporting `--json`.
