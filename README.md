# weave

Weave connects your devices to long-lived Pi Threads, terminals and Mac
windows. The Dispatcher routes your requests to Thread authorities and Hosts
and keeps your Projects. A Bot is a named Thread.

## The app

- Open **Home** to see what needs a decision. Choose **Next Waiting Request** to reveal
  the exact thread, including one in a minimized Block or a Bot.
- Use **⌘K** to find work. Type `>wt` to start a worktree, `>ns` to start a Session
  or `>vd` to open a Virtual Desktop on a supported Mac. Press Return to choose.
- Put threads, terminals and live Mac windows side by side in a Session. The optional
  Mac helper can also add a dedicated display in your current login. Each viewer
  explicitly opens the view. Control starts off.

See [Daily work in Weave](app/docs/specs/wve-276-daily-work.md) for the workflows,
permissions and keyboard shortcuts. The [app guide](app/AGENTS.md#commands) covers
building and pairing. To explore with sample data, run `bun install` and `bun run dev`
in `app/`, then open [a split Session](http://localhost:5174/?mock=desk) or
[the simulated desktop](http://localhost:5174/?mock=desktop).

## Use the Rust CLI

Run `cargo build -p weave-cli` and use `./target/debug/weave` from this checkout.
Bare `weave` shows Dispatcher status. The app is the interactive client.

```bash
weave whoami
weave api list
weave api describe thread.prompt
weave thread ls
weave thread inspect "$id"
weave thread prompt "$id" --key review-1 "Review the current changes"
weave thread events "$id" --follow
```

Native Threads require a Dispatcher with a v2 grant. They can run without a Session
or a compute Host. With a native directory, `weave thread create` returns a new
ID. See [native Thread controls](protocol/api/README.md) for home Sessions,
delegation, approvals, retries and replay.

In the paired app, open **Threads** in the sidebar. With a native directory,
choose **New** to start without a Session. From a Session, choose **Open a
Thread…** in New Block to view that same conversation. Removing the Block
or ending the viewing Session leaves the Thread running. **Close Thread**
stops it everywhere and keeps history readable.

The home button sets, moves or detaches the Session for future work. Check
the target on each approval, especially after a move. The current test
Worker accepts synthetic Session IDs `a`, `b` and `files`. An ordinary Host
Session can display a Thread but cannot yet supply its working tree.

### Headless runs and Bots

With a native directory, `weave run` starts a Thread and waits for its
reply. A Bot is a long-lived Pi Thread with a name and optional standing
instructions. Choose **New Bot** in the app’s Threads section or run

```bash
weave run --key summary-1 "Summarize the plan"
weave bots add Scout --instructions "Review changes for missing tests."
weave bots send Scout "Review the reconnect change"
id=$(weave bots show Scout | jq -r .threadId)
weave run --resume "$id" "Which test should we add first?"
```

All three ways of messaging Scout use the same conversation and approval
queue. See [headless results and retries](protocol/api/README.md#headless-runs-and-bots).

### Schedules and webhooks

In a native Thread, open the calendar to add a schedule or run one now.
A Bot name and its Thread ID address the same conversation.

```bash
weave schedules add daily-review --bot Scout --cron '@daily' -- "Review open changes"
weave schedules run daily-review
weave schedules occurrences daily-review --json
```

Use `--thread "$id"` for any native Thread. A signed webhook can also
[send to the same queue](protocol/api/README.md#schedules-and-webhooks).
No Host needs to be online to accept a prompt.

### Legacy Host commands

During WVE-310 use `weave host-run` for legacy ACP options such as
`--agent`. Only Dispatchers without a native directory support
`weave host-bots`. These commands and Host agent Blocks still use ACP.

```bash
weave agents
weave agents login --agent codex
weave host-run --agent claude "Summarize this project"
weave threads
```

`--agent` takes a preset, an agent from the config, or the id of an agent in the
[ACP registry](https://agentclientprotocol.com/get-started/registry), in that order. The
registry is fetched once a day (`weave agents list --refresh` fetches it now) and cached under
`~/.cache/weave` (`$XDG_CACHE_HOME/weave`). A registry agent runs from its own build for
this platform when it has one: downloaded on first use, checked against the registry's
sha256 when given, and unpacked into the cache. Otherwise it runs through `npx` or `uvx`,
which must be installed.

Agents sign in with their own CLIs. See `weave agents login --help`.

`weave host-run` sends one prompt and prints the reply: in a thread of its own, or in one
selected with `--resume <id>` or `--continue`. Nobody is there to answer the
agent, so `--approve` lists the tool kinds it may use (`read`, `edit`, `execute`, …, or
`all`) and everything else is refused. `--detach` leaves the turn running and prints the
thread's id; `--json` prints every update. `weave agents smoke` takes its prompt and `--approve`
the same way.

`weave threads` lists the threads open in the daemon, what each is doing and who's
attached (`--json` for scripts); `weave threads cancel <id>` stops a thread's turn and
`weave threads close <id>` closes it for everyone. `weave daemon status` describes the
daemon, `stop` stops it (its threads resume when you next attach), and `restart` picks up a
rebuilt weave. It keeps each
thread's transcript in `~/.local/state/weave/daemon/threads`, readable only by you, for
14 days. `--no-daemon` (or `[daemon] enabled = false`) runs agents inside `weave` instead,
ending them when it exits.

## Configure

For an agent that can recover the same turn after a restart, see the
[local durable agent](durable/README.md). It requires separate API billing
and explicit usage limits. Existing agents keep their own sign-ins.

`~/.config/weave/config.toml` (or the older `tui.toml`, or `--config`) defines agents, which client services each may
use, and MCP servers passed to every thread:

```toml
default_agent = "claude"
# Tools agents may run on the device of whoever sent the turn, through weave's own MCP
# server: all of them when absent, [] for none; an agent's `client_tools` overrides it.
client_tools = ["clipboard_write"]
# Tools the weave Host answers for the agent's own thread, such as renaming it; the same rules.
host_tools = ["rename_thread"]

[daemon]
enabled = false        # run agents inside each weave rather than the shared daemon

[agents.claude]
terminal = false          # don't let it run commands through weave
compaction = false        # no compaction updates (on by default)
notices = false           # no notices from the agent (on by default)
subagents = false         # no subagent threads (an ACP draft feature; on by default)
mode = "acceptEdits"      # the mode new threads start in, by the agent's id or name for it

[agents.codex]
mode = "workspace-write"  # Codex's modes: read-only, workspace-write, agent, agent-full-access
# Threads reloaded by load or resume aren't set to `mode`: they're in whatever mode the agent
# restores, and codex-acp restores none. Its own default covers them.
env = { INITIAL_AGENT_MODE = "workspace-write" }

[agents.opencode]         # a registry agent, with settings of its own
terminal = false

[agents.local]
command = "/usr/local/bin/my-agent"
args = ["--acp"]

[[mcp_servers]]
name = "files"
command = "mcp-server-filesystem"
args = ["/tmp"]

[[mcp_servers]]
name = "docs"
url = "https://mcp.example.com"
```

See `weave host-run --help` for workspace, daemon and tracing options.

### Run a configured operation on another Host

A thread can ask another Host to run a fixed program without starting an agent there.
Both Hosts must have joined the same Dispatcher. The target offers nothing by default.
For example, to let agents on other Hosts check the working tree at `/srv/example`, put
this in the **target's** Weave configuration.

```toml
[host.operations.status]
program = "/usr/bin/git"
args = ["status", "--short"]
cwd = "/srv/example"
```

The program runs as the Host user. Choose trusted programs, arguments and directories.
Consider what code a build can run from that directory, and what its output could reveal
to the calling agent. Keep credentials out of arguments and output. The Host clears the
inherited environment and sets `PATH=/usr/bin:/bin` and `PWD`.

A new thread sees the Dispatcher's [operation tools](docs/specs/wve-175-dispatcher.md#remote-operations).
To start one, its permission policy must already approve `execute`. Discovery takes a Host
name or ID. Start, check and cancel use the resulting Host ID and the same request key.
If the connection drops, check that key. An unknown outcome needs investigation before
any new attempt.

### Neovim beside a thread

An agent can show you a file in the Neovim you run in a terminal of its Session, at the line it's
talking about, and see the file, cursor and selection you have there (the `nvim_open` and
`nvim_state` Host tools, which `host_tools` chooses like the others). Each terminal's shell has
`WEAVE_NVIM`, a socket path for its Neovim to listen on, and `WEAVE_TERMINAL`, the terminal's
id. Neovim listens there with this line in your `init.lua`:

```lua
if vim.env.WEAVE_NVIM then os.remove(vim.env.WEAVE_NVIM); pcall(vim.fn.serverstart, vim.env.WEAVE_NVIM); vim.env.WEAVE_NVIM = nil end
```

Outside weave's terminals it does nothing. It removes a socket a Neovim that crashed left behind,
which Neovim 0.12 does itself and 0.10 and 0.11 don't, so of two Neovims started in one shell,
as with one suspended, the later has the socket. It unsets the variable for what Neovim runs, so
a Neovim in its `:terminal` doesn't take the socket over. Or start Neovim with
`nvim --listen "$WEAVE_NVIM"`; before 0.12 that fails over a left socket until you
`rm "$WEAVE_NVIM"`. The tools need Neovim 0.10 or later, and a terminal a Host opened before it
set these variables has neither. An agent opens a file only while you're in Normal mode, never
while you type or select, and never drops unsaved changes: with `'hidden'` off, the file opens
in a split.

## This repository

`weave` is a Cargo workspace at the repository root, one crate per directory: the Host protocol
(`protocol/`), the Host (`host/`), agents and their launch (`agents/`), ACP (`acp-core/`), a Rust
client of the Host (`host-client/`), the Dispatcher (`dispatcher/`), remote access (`remote/`),
the terminal holder (`holder/`), the `weave` binary (`cli/`) and two scripted
helpers for tests (`fake-agent/` and `fake-screen/`). [`AGENTS.md`](AGENTS.md) says what each owns, and
[`CONTEXT.md`](CONTEXT.md) is the glossary.

[The weave app](app/AGENTS.md), a client of the Host for the Mac, iPad and iPhone, lives in `app/`
(WVE-91). The optional [Mac screen helper](screen/AGENTS.md) lives in `screen/`.
The independent [mobile trackpad and Pencil tablet project](trackpad/README.md) lives in
`trackpad/` (WVE-81), with its own native build.

Decisions are in [`docs/adr/`](docs/adr/), the Host protocol's specs in
[`docs/specs/`](docs/specs/), and dated research in [`docs/research/`](docs/research/). The
repository-pinned Linear CLI is a separate install, `bun install --cwd .agents/tools/linear
--frozen-lockfile`; see [the tracker guide](docs/agents/issue-tracker.md).

Earlier iterations (the Portal Host Daemon, the Alpha app and their experiments) were retired in
[ADR 0014](docs/adr/0014-retire-portal-alpha-and-the-product-protocol.md) and are recoverable from
Git at commit `e30f6e93`; [ADR 0015](docs/adr/0015-bring-alpha-back-as-the-host-client-in-capacitor.md)
brought Alpha back as the app.
