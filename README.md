# weave

Weave brings your [ACP](https://agentclientprotocol.com) agents, terminals and Mac
windows together on Mac, iPad and iPhone. Each Host runs your work on its own computer.
The Dispatcher connects your devices to those Hosts and keeps your Projects and Bots.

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

## Run the terminal client

The terminal client runs fullscreen with the composer below the transcript.
Use `--no-alt-screen` to keep finished history in your terminal's scrollback.

```bash
cargo build                                        # from the repository root
./target/debug/weave --agent claude                # or codex, gemini
./target/debug/weave --agent opencode              # any agent in the ACP registry
./target/debug/weave agents                        # list presets, config and registry agents
./target/debug/weave -- my-agent --acp             # any ACP command
./target/debug/weave --agent claude --resume       # pick a previous thread
./target/debug/weave --continue                    # latest thread here, with the agent last used here
./target/debug/weave agents login --agent codex    # sign in; `agents logout` signs out
./target/debug/weave run --agent claude "…"        # one prompt, headless, reply on stdout
./target/debug/weave threads                       # threads open in the daemon
./target/debug/weave agents smoke --agent claude   # one headless turn, every event printed
```

weave remembers the agent last used in each directory in
`~/.local/state/weave/recent.json`, for `--continue` (see below).

`--agent` takes a preset, an agent from the config, or the id of an agent in the
[ACP registry](https://agentclientprotocol.com/get-started/registry), in that order. The
registry is fetched once a day (`weave agents list --refresh` fetches it now) and cached under
`~/.cache/weave` (`$XDG_CACHE_HOME/weave`). A registry agent runs from its own build for
this platform when it has one: downloaded on first use, checked against the registry's
sha256 when given, and unpacked into the cache. Otherwise it runs through `npx` or `uvx`,
which must be installed.

Agents sign in with their own CLIs. When an agent reports that sign-in is required,
`weave` offers the agent's sign-in methods and retries.

## Threads that keep running

Agents run in the weave daemon, which `weave` starts in the background the first time
it's needed, so a thread outlives the TUI. Two TUIs can attach to one thread; each sees
the other's prompts, and the first to answer a permission prompt answers it for both.

**Opening.** `--resume` and `--continue` only choose which thread to open:

| You run | Agent | Thread |
| --- | --- | --- |
| `weave` | `--agent`, else `default_agent` | a new one |
| `weave --continue` | `--agent`, else the one last used here, else `default_agent` | the latest here for that agent: open ones first, headless runs skipped |
| `weave --resume <id>` | the one the thread was started with, whatever `--agent` says | that one, in its own directory |
| `weave --resume` | `--agent`, else `default_agent` | chosen from a list |

Whichever it is, a thread open in the daemon is attached to: the transcript so far, the
turn if it's still running, and any question the agent is waiting on. A thread a stopped
daemon left open is taken up again, its transcript from the daemon's journal. Any other is
reopened from the agent's own history. In the list (`--resume`, Ctrl+R), threads open in
the daemon wear a badge: `● running`, `● waiting on you`, or `● open` when idle, with how
many TUIs are attached, and `headless` for `weave run`s. Threads a stopped daemon left
open lead the list for 30 minutes after they were last used, as if it had stayed up, and
then take their place among the rest.

**Leaving.**

| You | The turn | The thread |
| --- | --- | --- |
| Ctrl+D (empty prompt), close the terminal, or quit | carries on | stays open, and closes after 30 idle minutes with nobody attached |
| Ctrl+C | stops; Ctrl+C twice once idle quits | as above |
| switch thread (Ctrl+R) | carries on | closes at once if it's idle and nobody else is attached |
| `weave threads close <id>` | ends | closes for everyone |
| `weave daemon stop` or `restart` | is lost | reopens with its transcript when next attached |

A blank thread, one nothing has been sent in yet, has nothing to come back to, so it
isn't kept: quitting closes it at once (a minute later if the TUI was killed instead),
`weave daemon stop` closes it too, and a TUI that reconnects starts a new one. It's never
listed, so `--continue` passes over it; `/reload` still comes back to it.

The daemon itself exits 10 minutes after its last thread and client are gone. Journals of
threads untouched for 14 days are removed.

When the daemon restarts under an open TUI, the TUI reconnects by itself and carries on in
the same thread, its transcript and draft as they were; a turn the old daemon was running
ends with it. It waits about 15 seconds for a daemon to come back without starting one, so
`weave daemon stop` stays stopped; `/reload` then starts it again.

`weave run` sends one prompt and prints the reply: in a thread of its own, or in one
named as the TUI names them (`--resume <id>`, `--continue`). Nobody is there to answer the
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

## Keys

| Key | Does |
| --- | --- |
| Enter / Shift+Enter | Send / new line. Mid-turn, Enter steers the running turn: the message joins it, with agents that take steering (Claude, Codex). Otherwise it's queued for after the turn, as the agent's slash commands always are |
| Tab | Mid-turn, queue the message for after the turn instead of steering it |
| Esc, Ctrl+C | Stop the running turn; Ctrl+C twice when idle quits |
| Ctrl+D | Quit, on an empty composer; a running turn carries on in the daemon |
| `/` | Complete the agent's slash commands |
| `/new` | Start a new thread in this directory, as Claude Code and Codex do; one still at work carries on in the daemon |
| `/reload` | Restart the TUI in place, picking up a rebuilt weave, and reattach to the thread; the daemon and the agent carry on, mid-turn too (rebuild the binary you run: `cargo build --release` for `weave` on your PATH). After the daemon went away for good, it starts it again |
| `/rename <title>` | Rename the thread for every client of the weave Host, in place of the agent's own `/rename`; titles the agent sets afterwards don't replace it |
| `@` | Fuzzy-find a file to attach (tab completes; respects .gitignore): embedded, as an image or audio, or as a link, as the agent allows. Quote paths with spaces: `@"my notes.md"` |
| Shift+Tab | Next mode |
| Ctrl+O | Thread settings (mode, model, and the agent's other options) |
| Ctrl+R | Switch to another thread |
| PageUp / PageDown, wheel | Scroll the transcript (fullscreen) |
| Ctrl+Home / Ctrl+End (or Alt+< / Alt+>) | Jump to the start / back to the newest output |
| Esc while scrolled back | Return to the newest output (before it stops the turn) |
| Drag | Select transcript text; it is copied when you release |
| Click | Open or close a tool call's card, or a run of them folded into one row (fullscreen) |
| Ctrl+T | Full transcript: whole command output, diffs, thoughts and compaction summaries (a pager inline) |
| Alt+← / Alt+→ | Watch the previous / next agent's transcript when the agent runs subagents (Alt+B / Alt+F on an empty draft); Esc goes back |
| `/subagents` | Pick a subagent to watch, with what each is doing (once there are any) |
| F3 | Find text in the full transcript: newest match first, ↑/↓ (or Ctrl+P/Ctrl+N) between matches, Enter to keep reading, Esc to close. In the inline pager, `/` then `n`/`N` |
| `?` | Keyboard shortcuts (on an empty composer) |
| Ctrl+G | Switch between the basic and Vim composers, keeping the draft (with `vim = true`) |
| Ctrl+V | Paste an image from the clipboard as `[image N]` (dragging an image file in works too); in Ghostty and kitty its thumbnail shows above the composer, and fullscreen, in the prompt once sent |
| `!` | Shell mode: run a command in the thread directory (shown here, not sent to the agent) |

### Vim composer

With `[tui] vim = true`, longer drafts get a Vim composer: new blank threads open in it,
Shift+Enter in the basic composer moves the draft there, and Ctrl+G switches either way.
Replies start in the basic composer again. It has relative line numbers (the cursor's line
numbered from the top), grows to 12 rows or 40% of the screen and then scrolls, and its
bottom row shows the mode.

- **Modes:** Normal, Insert (`i a I A o O`, `s S C`), Replace (`R`), Visual (`v`, `V`).
- **Motions:** `h j k l`, `w b e ge` and `W B E`, `0 ^ $`, `gg G`, `f F t T ; ,`, `%`,
  `{ }`, Enter, `+ -`, with counts.
- **Editing:** `d c y` with motions or text objects (`iw aw iW aW`, brackets, quotes),
  `dd cc yy D C Y x X r J ~ p P`, `u` and Ctrl+R, and `.`.
- **Search:** `/` and `?` within the draft, then `n` and `N`.
- **Keys that differ:** Ctrl+Enter sends from any mode (Cmd+Enter too, where the terminal
  reports it), and Enter starts a new line. Esc only changes mode, so it never interrupts the
  agent; Ctrl+C does. In Normal mode, `k` on the first line and `j` on the last step through
  earlier prompts, and `/` on an empty draft starts a slash command.

### Subagents

When an agent delegates to subagents (ACP's draft Subagent Sessions; Claude and Codex both
do), weave shows them as Codex shows its own. The main transcript gets a row as each one is
spawned, sent input, and finished (`• Completed Robie └ <its reply>`), and the status shows
how many are running. Alt+←/→ or `/subagents` switch to a subagent's own transcript; Esc
comes back, Ctrl+C stops one the agent lets you stop, and its permission requests show here,
named. Messages always go to the main thread.

Permission requests, agent questions (forms and links) and pickers take over the input
area with their own keys: approvals take `y` (allow), `a` (always), `esc` (reject) or a
number. Links open in your browser only after you choose to.

The transcript looks like Codex's: commands as `• Ran cmd` with their first lines of
output, reads and searches grouped as `• Explored`, edits as numbered, tinted diffs, and
code highlighted with Catppuccin themes. Fullscreen, the agent's work folds as it does in the
app: tool calls in a row, with the thinking between them, into one shaded row such as
`• Ran 9 commands, 2 edits · 2m 17s`, a lone call too, saying how many failed, and each call
in it to a card, its title and status on one row. While a turn runs, its latest work is one `• Working` row with the step
it's on. Click a row to open it; Ctrl+T shows everything open. Colors adapt to your terminal's background, which
weave asks the terminal for at startup.

Fullscreen leaves your screen as it was when you quit, then prints how to reopen the
thread (`weave … --resume <id>`). Selections are copied with `pbcopy` on a local Mac,
otherwise through the terminal (OSC 52, also over SSH and in tmux with passthrough on).
Your terminal's own selection still works with its mouse-reporting override, usually
Shift-drag (Option-drag in iTerm2).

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

[tui]
alternate_screen = "never"  # always run inline; "auto" (default) and "always" run fullscreen
# Footer status line: model, agent, mode, directory, thread, context (% used), and cost
# (at the right; Claude's adapter reports an API-price estimate even under a subscription).
# [] shows "? for shortcuts".
status_line = ["agent", "model", "mode", "context", "thread", "cost"]  # the default; "directory" is off
notifications = true   # desktop notification when a turn ends or needs you, while unfocused;
                       # in Rex, Rex notifies from the thread's status instead
terminal_title = true  # window title: activity spinner, thread title, project
vim = true             # the Vim composer for new threads and multi-line drafts (off by default)
images = "never"       # no image thumbnails; "auto" (default) shows them where the
                       # terminal draws Kitty graphics placeholders (Ghostty, kitty; not in tmux)
mermaid = false        # show Mermaid diagrams' source instead of drawing them as text (on by default)
math = false           # show TeX math's source instead of Unicode (on by default)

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

Other flags: `--no-alt-screen` (inline for this run), `--no-daemon`, `--cwd`, `--add-dir`, `--no-fs`, `--no-terminal`, `--trace FILE` (ACP SDK
trace-viewer format; with the daemon, the thread's agent from when this weave attaches, for
as long as it stays) and `--log-file FILE` (diagnostics). Agents' stderr goes to the
daemon's log, `~/.local/state/weave/daemon/daemon.log`, or with `--no-daemon` to
`--log-file`.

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
the terminal holder (`holder/`), the `weave` binary (`cli/`), the TUI (`tui/`) and two scripted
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
