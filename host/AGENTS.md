# host

**WVE-310 cutover.** Read the root `AGENTS.md` first. The Host serves
machine resources. The Dispatcher routes Thread v2 directly to Pi Durable.
The historical guidance below on ACP, Host Threads, journals, agent tools
and sign-in is superseded. Use `src/client.rs` for the current handler list
and `src/config.rs` for machine settings. Preserve the instructions for
machine resources, authentication and testing.

In the Host, `client` is one client's connection (`host/hello` first, then requests across
any agents and threads) and `thread` the task that owns an open thread: its agent, its
journal (`journal`, JSONL under `~/.local/state/weave/daemon/threads`, 0600; each line's
position is its event's `seq`, the header's creation time the journal's id; Hosts of protocol
version 2 kept them in `daemon/sessions`, which `journal::move_from_version_2` moves once, and
whose records `journal::version_2` still reads, WVE-200), the clients
attached to it, its turns, and its pending requests. Everything a thread's clients are
sent is journaled, so attaching after a position replays only what follows, and a restarted
Host resumes threads it left open (suspended). A thread `thread/create` opened is blank
until it's prompted (`ThreadHandle::is_blank`): it isn't listed, closes `blank_grace` (a
minute) rather than `idle_grace` after nothing needs it, and closes rather than suspends when
the Host stops, its journal removed; the TUI detaches from a blank thread with `ifUnused`
when it quits or switches away, and opens a new one when it reconnects to a Host that
dropped it. Journals untouched for 14 days are pruned at startup and hourly, never an open
or a labelled thread's (`lib::labelled`; the journals are indexed before the startup prune, so
their labels are known). Labels (WVE-173) are a `labelled` entry with all of them after each
change, and the header's `labels` for those a thread started with or a closed one carried;
`Summary` and `Recorded` keep them, `thread/label` is `Command::Label`, and `client::check_labels`
checks those `thread/create` and `thread/run` give. Context usage and the last completed compaction
(WVE-174) are `journal::Usage`, noted from the thread's own `usage_update`s and
`compaction_update`s as `Actor::record` journals them, read again from a journal (`journal::usage`,
and `record_of` for the index), and carried into a closed thread's new journal header; watchers
hear of usage once it moves by a hundredth of the window (`thread::stepped`). Each thread's last
agent message preview and timestamp (`journal::LastMessage`, `MessageTracker`, WVE-265) follow the
same path — tracked in `Actor::record`, committed to `Summary` when not running so streaming never
floods watchers, indexed in `record_of`, and carried into a closed thread's new header. A prompt is journaled with its turn (`turnStarted`, with the client's origin);
turns end in `turnEnded` for every client. `turn/steer` (a `features` entry) passes a steer to
the agent only while a turn the Host started runs, journals it as `turnSteered` where the
agent took it, and otherwise answers `notRunning` for the client to prompt with it instead. Each thread's queue (`queue.rs`,
a `features` entry, WVE-107) is the thread task's: `queue/add` starts a turn when none of the
thread's own runs and nothing waits, and otherwise journals a `queued` entry; `advance` starts
the first queued prompt whenever the thread's turn isn't running and the queue isn't paused,
with that prompt's origin and its id in `turnStarted`. A cancelled or failed turn pauses a queue
that holds prompts (`queuePaused`), and prompting, adding or `queue/resume` resumes it. The queue
is rebuilt from the journal (`Queue::from_records`); a closed thread's new journal header
carries it on, as it does a title; taking up an interactive thread with prompts waiting pauses
it as `interrupted`, and a Host starting takes up suspended headless threads whose queue waits
(`Daemon::resume_queues`). A turn a stopped Host left open ends `interrupted` when the thread is
taken up (`client::reopen`, `errors::interrupted`, WVE-144); a headless thread continues its
own once, from its origin, before its queue starts anything (`thread::Continuation`, started
before the task runs), and its `turnStarted` names the turn in `continues`, which also keeps a
continuation from being continued again. That `turnStarted` is journaled in `client::reopen`
with the interrupted turn's end, before the agent is prompted, so a reader never finds one
without the other; `journal::turn` gives the interrupted turn's `continuedIn` from it (WVE-168).
Those threads are taken up at startup too. A thread's successor (`thread/setSuccessor`,
`Command::SetSuccessor`) is a `continuedIn` entry, kept in `Summary` and `Recorded` and carried
into a closed thread's new journal header; `host_tools::tell` sends a report to the last of the
caller's successors (`Registry::latest_successor`). Request keys (`admissions.rs`, feature `requestKeys`) are admitted
before `thread/run`, `turn/start` and `queue/add` act: a line in `admissions.jsonl` beside the
journals, synced, then the answer, or a refusal that frees the key. The key is journaled with the
`turnStarted` or `queued` entry it caused, so a repeat of a key a stopped Host never answered
finds out from the journal whether the work happened (`client::keyed`). Keys go with the journals'
retention. Permission requests and elicitations are pending
requests (`pending/added`) every attached client sees, and later attachers in their state;
the first `pending/answer` counts, and `turn/cancel` cancels them, those a headless thread
offered too (below). `threads/watch` (a
`features` entry) keeps a client's list of the Host's threads live without attaching:
`Shared::watch` answers with `Shared::listings` and registers the connection under the
watchers' lock, so nothing comes between, and `tell_updated` sends `threads/updated` from
each thread task's `update_summary` (the change that sends `thread/changed`, unless the
thread is blank) and from `finish` (suspended or closed), and `threads/removed` when a
thread is deleted, its journal pruned, or closed while blank (`tell_removed`). A watcher for
labels (`Watcher`) hears of the threads that carry them, and of one that stops carrying them
once more, through the threads it last heard of while they did (`matched`). Take the watchers' lock before
the registry, never while holding it. `files/list` (`files.rs`) lists a directory on the Host's computer for clients
that aren't on it: names and kinds, off the dispatch loop, with paths worked out from their text
so symlinks stay as named. It's the first of the `files/*` family, which `files/search` and
`files/read` are to join. `files/preview` (`files/preview.rs`) binds short-lived, single-use
reads to the attached Thread, connection and inspected object. No bytes on inspection,
and each read outside the workspace needs explicit consent for that file.
`worktrees/review` (`git/review.rs`) reads a comparison in the attached Thread's checkout.
Its branch and commit lists are local. Read a pair only for a changed path in that
comparison, bounded and without following worktree links. Keep it separate from
the edits the agent reported in the journal.
The Host is git-aware (ADR 0019, `git.rs`, through the `git` command
with the agents' environment, `GIT_OPTIONAL_LOCKS=0` and no prompts): a thread's `GitLocation`
(repository by primary worktree, worktree, branch, remote without credentials) is read alongside
starting its agent, kept in its summary and `Registry::known` and the header of any journal it
begins, and read again after each of its own turns (`Command::Located`, which sends
`thread/changed`). A remote is known by one identity on every Host (WVE-213, `remotes.rs`, feature
`resolved_remotes`): the URL `git remote get-url` gives, git's `insteadOf` rewrites applied, then
for an SSH remote the `hostname` `ssh -G` prints for its host (`OpenSsh`, five seconds at most),
unless it's an address or a name within the host written, as `ssh.github.com` (`standing_for`),
looked up once per user, host and port and kept for the Host's life (`Remotes`), but for one that
took too long, tried again after a minute; the host as written when ssh can't say, and a host
that isn't a plain name (`SshTarget::new`) never reaches `ssh`. Hosts are lowercase. The lookups
are a seam, `DaemonConfig.ssh` (`SshHosts`): every test gives one, `AsWritten` or its own
aliases, so none reads the person's SSH configuration, which `ssh` finds through the account's
home whatever `$HOME` says. `Git::same_repository` lets `client::place` take a `remote` whose
host is an alias here, as one from a Host without `resolved_remotes` or an older Project record
gives it. `worktrees/*` list, make (beside the repository as worktrunk lays them out,
`git::worktree_path`) and remove worktrees; `Shared::release` refuses while a thread in one runs
a turn or waits on a request, and otherwise closes them, for `worktrees/remove` and for
`worktrees/release`, which worktrunk's `pre-remove` hook asks through `weave worktrees
pre-remove`. The Host never removes a worktree on its own. `repos/init` (`repos.rs`, WVE-178,
feature `repos_init`, which services may ask too, in `FOR_SERVICES`) makes a directory a
repository of its own with a client's first files, as the Dispatcher makes a Bot's home: a
path whole or under `Shared::home`, refused before anything is made when it is, or would be,
inside another work tree (`Git::work_tree_top` of the nearest directory there); made with its
parents, `git init` unless it's the top of one; the files, within it and outside `.git`, written
with `create_new` only when none is there, and committed alone (`Git::commit_only`, `commit
--only`, hooks running) when git knows who to commit as (`Git::knows_who`,
`user.useConfigOnly`), else left uncommitted, saying why. Disk work runs off the dispatch loop
(`spawn_blocking`); refusals are invalid params whose message a client passes on. Tests run git with
`GIT_CONFIG_GLOBAL=/dev/null`, so the person's git configuration stays out. Host-run terminals reach
clients as `terminalOutput`/`terminalExit` events; the Host strips agents' `_meta` terminal
output after turning it into the same events, so each chunk arrives once. The Host resolves
agents by id (`../agents`) and starts them in the thread's directory with its own
environment over the login shell's (`instance.rs`), which their Host-run terminals start in too
(`Launch::agent_environment`, handed to `acp-core`); an agent started for no thread (to
answer `agents/get`, sign-in or listing) is a spare the next thread for that agent and
directory takes, stopped after a minute unused. New threads start in the agent's configured
`mode` (`modes.rs`), those `thread/run` starts too (ADR 0026); when a thread's policy rejects a
permission request, it journals a `notice` saying which tool, its kind and `--approve` for it
(`thread::rejected_text`). `Unapproved::Reject` offers a permission it would reject or a question
it would dismiss only while a person attends (`Actor::attended` excludes observers and
`thread/run` followers, WVE-147). `Unapproved::Wait` offers it even unattended, through
detachment (WVE-281). `Pending::offered` holds the fallback. The actor timer and
`Actor::answer` enforce `DaemonConfig.answer_deadline` (30 minutes from creation, shorter
in tests). Expiry applies the fallback, resolves `cancelled` and journals a notice
(`thread::expired_text`). Agents cannot select or inherit Wait. `Ask` has no deadline.
When a thread of a preset or registry agent opens, `updates.rs` looks for
a newer version in the background, one lookup an hour per package (or for the registry's
catalog) with the version source swappable (`DaemonConfig.upstream`), and tells the agent's
threads of an older one, which tell their clients (`agents/updateAvailable`,
`ThreadState.update`). `agents/update` is `weave agents update <agent>` checked with the Host's own
launcher; `thread/reopen` has the thread's task swap its agent process for one of the
current version once no turn runs or request waits, taking the thread up through ACP resume
or load, journaling `agentReopened`, and going back to the old version when the new one
can't (`tests/updates.rs`). A blank thread may have no history. It takes a fresh ACP session
in the new process before the old one stops, keeping the thread id. `thread/session.rs`
translates the root's id at the agent boundary. `identity.rs` gives new Threads a Weave id.
The journal and `Recorded` keep the initial and replacement ACP ids through suspension and
close. Pruning saves a private binding so a bookmark can still reach the provider's history
(ADR 0044). An ACP `initialize` from a client of the old protocol is answered with
the protocol version, so it reloads into the current weave. Before it stops, the Host drains
(WVE-143, `Shared::begin_drain`): `Actor::prompt` refuses new turns with `host_stopping`,
`enqueue` queues and `advance` holds the queue, while `wait_for_turns` waits, up to
`drain_timeout` (5 minutes), for every thread whose `Summary::activity` isn't idle, but the
one whose agent process is `except`. Each agent process gets a name, `WEAVE_AGENT_PROCESS`
(`Launch::process`, kept in `Summary::agent_process`), which a `weave` it runs passes as
`except`. `host/drain` begins a drain for a client, which `lapse_drain` ends if that client
goes before the Host stops (then `Command::Advance` restarts queues); `Daemon::drain` is the
signal's, which skips a drain a client already waited out. Host tests
(`tests/daemon.rs`) run in-process with fake agents sharing one state file,
named in a test config.

A checkpoint-capable agent (WVE-291, ADR 0045) gets its root turn ID through
ACP. Its turn survives a disconnect. `thread/checkpoint.rs` keeps the Host
side of an unfinished turn beside its journal. Record an input before sending
it and filter replay by stable entry IDs. Never turn a suspension into a
cancelled answer. See `../durable/README.md` for the isolated integration test.

A service follows human requests without attaching (`service/watchPending`, WVE-277).
`pending.rs` serializes the snapshot with changes. `thread::Actor` gives a request one random
ID across attached clients and the service. Publish additions only for permissions and
elicitations, and remove them on every resolution, including suspension. The summary carries no
request text or tool input. Never count a watcher as a person.

Visuals (WVE-297) belong to the publishing Thread. `visuals.rs` prepares a page before
the thread accepts it. Only the thread assigns its place in the journal and checks
the revision. `visuals/read` checks the client's attachment and resolves that specific
revision. Page files in the journal's sibling `.visuals` directory live as long as
the journal. Keep deliberate close and reopen separate from recovery after a stop.
`visuals/source.rs` reads local inputs only with preapproved reads in the checkout.
Neither file paths nor the agent's own tool reports grant a client a page.


Service tools (WVE-171, ADR 0027) are `service_tools.rs`: the Dispatcher's declared tools are
kept with it in `devices.json` (`Devices::declare_tools`, `service_tools`), offered in every
thread set up after (`client::service_tools`, `Mcp::declare`), and a call to one is a
`service/toolCall` to the connection that declared them last (`ServiceTools::serve`), which
answers with `service/answerTool`; the connection ending fails its calls. Client tools (WVE-89, ADR 0009) run on a client's device for an agent: `clipboard_write`,
whose catalog is `weave_host_protocol::tools`. `mcp.rs` is the Host MCP server, `weave`, which
`client::setup` declares for every thread setup under a new `serverId` or token (a
`Binding` the thread keeps, bound to its id once the agent gives it, so calls that come
first wait for it), with the tools the config's `client_tools` choose. The binding and the
configured servers make up the thread's `Servers`, whose statuses (WVE-160) are
`ThreadState.mcpServers` and `thread/changed`'s: `weave` declared, connected from the
agent's first 2026-07-28 request (`Command::SummaryChanged`), or unavailable, and each
configured server passed or skipped. It speaks MCP
2026-07-28 only and answers `server/discover`, `tools/list`, `tools/call`, an empty
`resources/list`, and `subscriptions/listen`, which it acknowledges and holds open (Claude
Code opens one regardless); `initialize` is refused with `-32022`, and the thread journals a
`notice` that the agent can't use client tools. Agents that advertise `mcpCapabilities.acp`
reach it over ACP: `acp-core`'s `mcp/message` handler hands calls to the `McpProvider` the
Host installs on each agent it starts (`AgentHandle::provide_mcp`). The rest get the stdio
server `weave mcp-bridge` (`DaemonConfig.mcp_bridge`, the Host's own binary), which `relay`s
bytes to `mcp.sock` beside the Host's socket (same mode and peer check), after its token. A
`tools/call` becomes `Command::ClientTool` in the thread: a `clientTool` pending request for
the client that sent the running turn's latest prompt or steer, if it's attached and lists the
tool, which only that client may answer (`not_target`); otherwise a tool error at once. The
target detaching fails it as one that may have run; the agent cancelling it withdraws it.
Agents get only text in `content`, since Claude Code gives the model `structuredContent` in
its place. Host tools (`host_catalog`, chosen by the config's `host_tools`; ADR 0020) are
answered by the Host itself, in `host_tools.rs`, for the bound thread: each is a Host protocol
method seen from inside the thread, through the same code as the client request (the free
functions in `client.rs`: `list_threads`, `get_thread`, `run_as`, `add_queued`, `steer_turn`,
`cancel_turn`), answering with its JSON or a tool error. `start_thread` starts a delegated
thread (`thread/run` with the `thread` turn origin, its journal header's `started_by` naming
the caller, its policy `PermissionPolicy::within` the caller's); every tool reads and acts on any
thread (ADR 0023), and `[delegation]` caps depth and the caller's own running delegated
threads (`one_more`, `room`). A thread's task reports to the thread whose agent began its
running turn (`Actor::caller`, the turn's `thread` origin) when that turn ends (`ended_text`,
with `journal::latest_turn`'s last message) or waits on a person (`waiting_text`), through
`host_tools::tell`: a steer into the caller's running turn, or else `queue/add`, taking the
caller up again first if it isn't open. A report's origin has `report: true`, and a report's
turn reports to nobody, which is all that keeps two threads from trading reports. `rename_thread` sends `Command::Rename` as `thread/rename` does.
The terminal tools (WVE-233) `list_terminals`, `read_terminal` and `write_terminal` are
`terminals/list`, `terminals/format` (text, trimmed, answered as the text) and `terminals/write`
through `client::list_terminals`, `format_terminal` and `write_terminal`, for the calling
thread's Session only: `Shared::session_of` takes the Session at the thread's own directory
(its `git.worktree`, else its directory) when the Session's record names the thread, and the
Session's terminals from `session_contents`, reading no layout. A thread in no Session, or an
id that isn't one of its Session's terminals, gets a tool error, and they take no `host`. What
`write_terminal` types the thread's permission policy doesn't check.
The Neovim tools (WVE-233) `nvim_open` and `nvim_state` reach the Neovim listening in one of
those terminals, by the same resolution (`host_tools::session_nvim`): the terminal `terminal`
names, or the one terminal of the Session's whose socket accepts a connection; none or several is
a tool error, the first saying how to set Neovim up (`nvim::setup`). The `nvim` module does the
rest: `nvim::rpc` is a MessagePack-RPC client of one Neovim, a request at a time, each with a
deadline (connecting 1 s, each call 5 s), passing over notifications and answering Neovim's own
requests with an error, over the codec in `nvim::msgpack` (hand-written, no dependency, public
for the tests' fake Neovim). The tools know no MessagePack and the terminals know no Neovim.
Each tool checks Neovim's version (0.10 or later, for `getregion()`) and that it isn't blocked
on a key, with `nvim_get_api_info` and `nvim_get_mode`, which Neovim answers at once even then,
and then runs a fixed Lua script (`open.lua`, `state.lua`) with `nvim_exec_lua`, the path and
numbers as its arguments, so no argument becomes a command. `open.lua` acts only in Normal mode:
it goes to a window of the tab page that shows the file already, else puts the buffer in the
current window (`nvim_win_set_buf`, which fails rather than drop a modified buffer 'hidden' won't
hide), else in a split; it marks the jumplist first. `state.lua` reads a selection live from
`getpos('v')` and the cursor, and none outside Visual and Select modes.
A rename journals `Entry::Renamed`, and
the thread task keeps the title in `renamed`, leaving the agent's later titles out of the
journal and summary. `journal::kept_title` reads it back for a suspended thread, and a closed
thread's new journal header carries it on. A thread shows its rename or else its agent's last
title (`journal::shown_title`; `Recorded::title` for one the Host isn't running), and is ordered
by its last activity, the last journal record that is some (`Entry::is_activity`): taking it up,
and the commands, modes and usage its agent tells as it's taken up, aren't. The TUI lists `clipboard_write` (`daemon::capabilities`) and runs calls targeted at
it with `Tui::try_copy`. Host tests (`tests/daemon.rs`) give the fake agents an
in-process bridge (`StdioMcp`) that runs the same `relay` to the Host's real socket, and a
Host whose agents take MCP over ACP (`daemon_over_acp`).

Terminals (ADR 0022, WVE-152, `terminals/`) are kept alive by an `Owner` outside the Host
(`owner.rs`): holders (`holder.rs`, `weave-holder` beside the Host's own binary, in
`DaemonPaths::terminals`), later perhaps Rex blocks. The seam is the holder protocol's messages
over bounded channels (`Wire`), so nothing above it knows which owner a terminal has, and a slow
reader holds its owner back rather than the Host buffering.

- **Starting holders:** `systemd-run --user` on Linux when the user's systemd answers, since the
  Host's `KillMode=mixed` unit would take a child with it; `weave-holder spawn` otherwise. The
  agents' environment goes in a 0600 env file the holder removes once read.
- **A terminal's environment:** the agents', with `WEAVE_TERMINAL`, the terminal's id, and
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
  scope's watchers (`terminals/watch`, the same no-gap watch as threads') stay current. A
  terminal's scope is the deepest worktree its directory is in, else the directory, symlinks
  resolved. `Shared::release` refuses a worktree while one of its terminals runs a command
  (OSC 133), and otherwise closes them with its threads.
- **The stream:** `terminals::stream` serves a terminal's stream (`weave-terminal`) to local
  clients on `terminals.sock` beside the Host's socket (`streams::serve_local`,
  `Daemon::serve_streams`, WVE-167, which screens' streams share), and on connections the Dispatcher carries for a
  device (`serve`, with the device), generic over its transport. It
  checks the ticket, connects to the owner afresh, attaches with a snapshot for the owner's codec
  or VT for another, with the history when the client asks, and relays frames, reading the owner
  only as fast as the client takes them, so the holder's 4 MiB resync handles a slow device; a
  client's `{"resync": {}}` asks the owner for one (`resync`). The size follows the stream that
  last typed (`Terminals::typed`, `resized`), and clipboard writes go to it alone.
- **Tests:** `tests/terminals.rs` drives it all through a real client, against a fake owner that
  leaves out `command` and `opened_from` (`tests/fake_owner`, which `tests/daemon.rs` shares for
  the terminal tools), and against real holders it builds with cargo. `tests/daemon.rs` tests
  the Neovim tools against a fake Neovim (`tests/fake_nvim`); `nvim/tests.rs` tests the scripts
  against a real `nvim --headless --listen`, skipped when there's no `nvim` 0.10 or later on PATH.

Screens (WVE-236, WVE-276, ADR 0040) show a window or a dedicated Virtual Desktop. A
single Swift helper (`../screen/`) lists windows, checks permissions and runs all the Host's
captures. The Host starts `weave-screen serve` on demand and keeps it running. On macOS the exit
of another process of the same executable interrupts the helper's ScreenCaptureKit streams.
Never run a second helper for a listing or a permission check.

- `ScreenHelper::find` accepts `WEAVE_SCREEN_HELPER` or looks beside the Host on macOS. On Linux
  only an explicit `weave-fake-screen` path with an existing `WEAVE_FAKE_SCREEN_DIR` enables
  this test fixture. `tests/screens.rs` and `../dispatcher/tests/carry.rs` pass the fake to
  `DaemonConfig.screens` directly. They use no real captures or macOS permission prompts.
- The Host's private owner-checked socket accepts an explicit `screens/permissions` request
  with `allowPrompt: true` from `weave-cli`. All other clients can only inspect permissions.
  Listing, keeping, attaching and opening a stream must never prompt. Screen Recording allows viewing,
  and moving or controlling windows also needs Accessibility.
- Check the same helper's non-prompting permissions response before every listing, ticket,
  stream open or explicit prompt. The original prototype could prompt during a listing.
  A missing or malformed response stops the request with instructions to update the helper.
- `screens/app_windows.rs` keeps a single live assignment per window for `screens_app_windows`.
  Only a person's explicit `screens/keepWindow` after `screens/list` on that connection and
  a saved `weave.app` Block can create it. Check Screen Recording, Accessibility and
  `appWindows: true` in the same helper's permission reply. Older helpers get no new command.
  Match the Session scope, Block id, window, pid and public binding before and after moving it.
  Other windows of the same process can belong to different Sessions. Never expose a keep
  or a release to an agent.
- Lock Sessions before the windows table, then a capture, then the helper. Never hold those
  locks while waiting for a reply. Queue a keep under the lock so a release cannot overtake
  it. A successful layout write or Session removal can only revoke a claim. Revoke pending
  moves too, and never launch a helper for cleanup. A cancelled keep still owns its late
  reply until the matching release has finished. The registration and tickets die with
  that helper. Loading a layout never recreates them.
- `screens/attach` checks the selected window's id and owner pid, which the helper rechecks at
  capture. For a kept window, require its binding, current listing, live assignment and
  saved Block again when issuing and spending a ticket, even to join an existing capture.
  Window 0 names one dedicated Virtual Desktop per Host and cannot have a binding. Both a
  desktop and a kept App view require `ownDisplay`. Only a confirmed virtual display with a
  nonzero, stable id may supply their frames or surfaces. Missing identity, fallback or
  replacement ends the stream. Only an ordinary window may fall back to capture in place.
- `streams.rs` serves the terminal and screen WebSocket subprotocols on `terminals.sock`.
  `tickets.rs` binds a short-lived, single-use ticket to a local stream or the requesting
  paired device. Only a local screen stream can receive a Mach surface service. Validate its
  helper pid, capture id when present and 32 lowercase hex digits. Keep the capability out of
  diagnostics, session documents and carried streams.
- `screens/serving.rs` routes the helper's frames to requests and captures by id. On helper
  death it fails pending requests and ends all captures. `screens/capture.rs` shares each
  capture among its viewers, starting on the first and stopping on the last. Reserve a closing
  desktop or App capture until END or process death. The last App viewer leaves the window
  parked without input, control, stream, capture or encoder. Removing its Block returns it.
  A dropped stream leaves via `Attached` even on cancellation.
- A stream's `Outbox` queues the latest display, format and input state for a joining viewer.
  Also replay desktop membership, without transient errors. A slow viewer drops video up to the
  next keyframe and asks for one when drained. Coalesce requests with `KEYFRAME_RETRY`. The
  latest viewer to open or resize sets `Fit`. An `inputOnly` stream joins at the current size.
  Captures encode only while a viewer needs encoded video, including the fallback when the
  helper cannot supply surfaces. A viewer that loses its native layer can request a
  `keyframe` to switch just that viewer to encoded frames. Bound every write, including
  the opening response, so a suspended viewer cannot keep a desktop alive indefinitely.
- Viewing starts with no control. The Host forwards only validated input from the stream
  that explicitly focused the capture while input was available. Release the helper's held
  buttons and keys on blur, transfer, loss of permission, disconnect and desktop changes.
  Acknowledge focus and report involuntary loss with `control` only to that viewer. Other
  viewers see only the shared `input` availability, as the helper reported it.
  On a desktop resize, increment the helper's `generation`, disable input and ignore earlier
  readiness events. Restoring availability never restores a viewer's control.
  Moving a window to the desktop and returning managed windows are separate explicit commands.

Sessions (ADR 0031, WVE-202, WVE-203, `sessions.rs`, spec section Sessions) are directories, known by a
terminal's scope (`Shared::session_scope`), with the threads and terminals that are theirs and a
layout document the Host stores and versions. Alongside the existing blank thread check,
App window membership checks only Block positions, ids and `weave.app` props.
`Sessions` keeps the records, one file each in `layouts/` named by a hash of the directory
and written whole (not `sessions/`, which
version 2 journals were moved out of), and the `sessions/watch` watchers. A client makes a
Session, never the Host: `sessions/set` when there's none, and `sessions/add`
(`Sessions::add`, feature `sessions_add`), which names threads and terminals in the directory
(`Shared::in_directory`) as the Session's. A record keeps those ids, and `Shared` says which are
still there (`session_contents`), blank threads too, worked out on every answer. What a
Session's thread starts joins it (`Shared::started_in_session`): a delegated thread when it's
first reported not blank (`Actor::update_summary`, by its `started_by` on this Host), and a
terminal `terminals/new` opens from one (`opened_from`). Nothing else in the directory is the
Session's, and a record from before WVE-203 that no client set a layout for is dropped when it
loads. `worktrees/remove` and
`worktrees/release` end the Sessions in the worktree (`Sessions::end_inside`), `sessions/end`
ends one for good, closing its own open threads and ending its own terminals first
(`Shared::close_session`, which refuses while one is busy; feature `sessions_end`), and ones whose
directory is gone end when the Host starts and when a client lists them. Take the Sessions' lock
before the registry and the terminals' state, never while holding either. Tests: the `sessions`
module of `tests/daemon.rs`.

Remote clients (WVE-90, spec `../docs/specs/wve-90-remote-clients.md`) reach the Host only through
the Dispatcher it joined (ADR 0030): the Host listens for nothing but its Unix socket, and opens
every connection to the Dispatcher itself (below). Until WVE-197 it listened on a loopback
WebSocket behind a Tailscale Serve entry of its own, for devices and services that paired with
it; that went. The server's end of those connections is `weave-remote` (`../remote/`), which the
Dispatcher shares: the WebSocket, its pings, deadline and limits (`websocket::serve_rpc`, for a
connection the Host opened as well as one accepted) and the preamble (`preamble.rs`). A remote
client can do what a local one can, except `host/shutdown`, `host/drain`, `dispatcher/join` and
`dispatcher/leave`, agent sign-in and sign-out (`forbidden`, `Connection::local_hello`), and a
service less: the first request handler (`Connection::refusal`) answers `forbidden` for any
method outside `FOR_SERVICES` (ADR 0027), attaching without `observe` or running with `attach`.
The only service is the Dispatcher the Host joined; `Connection::origin_for` lets only it name
what started a turn (`TurnOrigin::Service`, its name the one the Host keeps for it) or a thread on
another Host that asks (`caller`). The Host pings every 20 seconds and closes a connection with
8 MiB waiting to be sent beyond the replays it asked for (a `Backlog`, which an attach tells its
replay's size, `dispatcher.rs`), which attaches again after its position. The Host's socket and
in-process clients say `local`, and nothing else is taken there: a Host pairs with nothing, so
`pair` is refused everywhere and there are no `devices/*` methods or `devices` feature.

The Host's id and the Dispatcher it joined are `devices.json` (`devices.rs`, 0600). A Host whose
file still holds devices that paired with it before WVE-197 drops them when it loads it, and
notes `serveEntryLeft`; only then does `serve_entry.rs` touch Tailscale Serve, at startup
(`Daemon::remove_serve_entry`, which `weave daemon run` spawns) through `DaemonConfig::former_serve`
(`FormerServe`: the loopback address its entry forwarded to, and `weave_remote::access::Serve`,
the `tailscale` command or a test's), removing only the entry that forwards there, under the
computer's tailnet name, and forgetting the note once it's gone. One it can't remove, as where
only root may change Serve, it logs, and gives in `host/status` as `serveEntry` with the command
for the person (`sudo tailscale serve --https=<port> off`), looking again when a local client
asks for the status (`ServeEntry::recheck`). A Host in a new directory, as every test's and dev
Host's, never runs `tailscale`; tests give a fake `Serve` (`tests/joined.rs`).

The Dispatcher the Host joined (ADR 0030, WVE-194, spec `../docs/specs/wve-175-dispatcher.md`'s
Hosts) is `dispatcher.rs`: `dispatcher/join`, local only, takes a code `hosts/offer` gave there and
the Dispatcher's URL or, on its computer, its `hosts.sock` (`weave_host_client::remote::Opened`).
The Host proves a key of its own (`key.json`, `DeviceKey::kept`) in the first two requests
(`weave_remote::preamble`), keeps the Dispatcher's key in `devices.json` as the service it
joined (`Devices::join`, `leave`; taken at hello only on `Peer::Joined`, the connection the Host
opened, after `host/challenge` there) and where it is in `dispatcher.json`, then serves the
connection with `client::serve_joined` through `weave_remote::websocket::serve_rpc`. `keep` dials again with backoff (`DispatcherSettings`), and forgets the Dispatcher
when it closes with `CLOSE_REVOKED` or refuses the Host's key; `dispatcher/leave` closes with
`CLOSE_REVOKED` itself. A joined Host doesn't exit when idle, `host/status` names the Dispatcher,
and `Daemon::shutdown` closes the connection (`dispatcher::stop`); `resume_dispatcher` connects
again at startup. The tests are the Dispatcher's (`dispatcher/tests/joins.rs`), and what the Host
lets the Dispatcher do over the connection, against a fake one, `tests/joined.rs`.

The Dispatcher carries the person's devices' connections to the Host (ADR 0030, WVE-195; the
Host protocol's Connections the Dispatcher carries; feature `carry`). `dispatcher/carry`, which
`Connection::carry` takes only on `Peer::Joined` (it's in `FOR_SERVICES`), has
`dispatcher::carry` open another connection where the Host joined the Dispatcher, check its id at
`dispatcher/challenge`, present the token with `hosts/carry` and a nonce of its own, and check the
Dispatcher's signature of it (`carry_message`) against the key it kept when it joined
(`Devices::joined_signed`), closing the connection with `CLOSE_UNAUTHENTICATED` and serving
nothing when it's missing or wrong; then answer and serve it in a
task of its own (`serve_carried`, boxed as `websocket::serve` is, for the same cycle): the Host
protocol as `Peer::Carried { link, device }` (`client::serve_carried`), whose hello takes only
`Auth::Dispatcher` and gives the device the Dispatcher named, or a terminal's or a window's stream
(`terminals::stream::serve` or `screens::stream::serve` with the device, whose ticket it must be). A carried device is the
Dispatcher's: it isn't in `devices.json`, so revoking it is the Dispatcher's to do, by closing
its end. `Auth::Dispatcher` anywhere else is refused. The
connections carried for a Dispatcher close with `State::carried`, a token `leave`, `forget`,
joining another and `stop` cancel. `thread/create`, `thread/attach`, `threads/list` and
`thread/run` expand a leading `~` under the Host's home (`under_home`), as a client on another
computer names its directory there, and a new thread's directory must exist here
(`directory_here`). The tests are the Dispatcher's (`dispatcher/tests/carry.rs`).

Other Hosts (WVE-185, ADR 0029; the Host protocol's Other Hosts section) are reached through the
Dispatcher: Hosts don't pair with each other. A service that declared `hosts`
(`Devices::declare_tools`, `hosts_service`) gets the Host tool calls given another Host's `host`:
`host_tools::elsewhere` works the method's request out here (`request`, `start_elsewhere`: the
caller's directory under the home, `Shared::home`, as `~/…` from the repository's main worktree
with its `remote`, `counterpart`, or the location there of the Project the caller's directory
is in, `in_project_there`; the policy within the caller's; the agent's own key; and
`room`, `[delegation] running` less this Host's busy delegated threads, `busy_here`) and
`ServiceTools::call_host` sends it as `service/hostCall`, answered by `service/answerTool` as a
service tool call is. This Host keeps no record of it: the Dispatcher follows the turn and
reports with `thread/report` (`client::report_thread`, keyed), which `host_tools::tell` tells
as it tells this Host's own reports. On the serving side `Connection::origin_for` turns a
service's `caller` into the `thread` origin naming the other Host and its name, `client::place`
expands `~` and checks the checkout's remote, and `Actor::caller` ignores origins on another
Host. `Summary::turn_from_host` and `startedByHost` up the starting chain keep turns another
Host's agent began from reaching further (`host_tools::from_other_host`). Reports that take up a
closed caller do so one at a time (`Shared::taking_up_for_reports`), or two at once would take it
up twice. Projects (WVE-208) are the Dispatcher's: `list_projects` and a `project` given to
`start_thread` or `list_threads` ask it for them (`host_tools::projects`, `HostCall::ListProjects`),
and the Host works out the location and filters listings itself (`Scope`, `only_in`), comparing
real paths here (`real_here`). Peer Hosts (ADR 0017, WVE-109) are retired: `Devices::load` drops their pairings with the
other devices that paired before WVE-197, and `Daemon::new` removes `DaemonConfig::retired`
(`peers.json`, `host-key.json`). The tests are the Dispatcher's (`dispatcher/tests/hosts.rs`).

Credentials (ADR 0036, WVE-239; `credentials.rs`, `git_credentials.rs`, feature `credentials`):
the person's credentials as the Dispatcher the Host joined gives them, with `credentials/sync`,
which only that Dispatcher may send (`Connection::sync_credentials` refuses any peer but
`Peer::Joined`) and which carries the whole set: one left out is dropped. Each says how it's
used (`CredentialUse`). One for an agent's environment is added to `Launch::environment` in
`Shared::launch`, over the Host's own and under the agent's settings, which is never journaled
and isn't part of a `LaunchKey`; one past its `expiresAt` isn't given. One that is a file is
written under the home (`placed` refuses a path that leaves it), readable by the person only,
and removed when dropped. One for git (`CredentialUse::Git { remote, username }`) is scoped to
that exact HTTPS repository remote (`Credentials::git_for`) and answered only over the Host's
private `git-credentials.sock` (`Daemon::serve_git_credentials`, 0600, peer-UID checked);
`git_credentials::apply_environment` injects `WEAVE_GIT_CREDENTIAL_SOCKET` and `GIT_CONFIG_*`
(pointing to `weave git-credential`, with per-remote helper overrides and `credential.useHttpPath`)
into every agent (`Shared::launch`) and terminal (`client::terminal_environment`), never writing
tokens to disk or process environments. The set is kept sealed in `credentials.sealed` beside
`dispatcher.json`, under the key in `credentials.key`, so agents start while the Dispatcher is
away; a Host with no `DaemonConfig::dispatcher` keeps it in memory. The Host knows nothing of
which vendor a credential is for: the Dispatcher does (`dispatcher/src/signins.rs`). Never log
a value, put one in a journal or a status, or answer one to a client. Its tests are in the
modules and in `dispatcher/tests/credentials.rs`.

Dotfiles (ADR 0037, WVE-243; `dotfiles.rs`, feature `dotfiles`): the person's terminal dotfiles
synced from the Dispatcher the Host joined via `dotfiles/plan`, `dotfiles/put` and
`dotfiles/apply` (`Peer::Joined` only, in `FOR_SERVICES`). Blobs are cached by SHA-256 under
`$WEAVE_DAEMON_DIR/dotfiles/blobs/`, materialized under `files/` (`0600` under `.ssh/`, `0755`
when executable, `0644` otherwise), and linked into `$HOME` via file-level symlinks (real parent
directories, `0700` for `~/.ssh`, never folding `~/.config` or `~/.ssh`). Tracks owned symlinks
in `manifest.json` for clean removals and blob GC, refuses paths leaving `$HOME`, and reports
unmanaged existing files or unmanaged symlinked ancestor directories as conflicts rather than
clobbering them. In `auto` mode, if `$HOME` already holds a local git checkout matching the
configured canonical remote (`git::inspect_dotfiles_checkout`, resolving SSH aliases via
`remotes.rs`), the Host stays in `local` authoring mode without touching symlinks and reports its
local commit, dirty state, and commits ahead.
