# tui

The interactive terminal client (`weave-tui`): fullscreen transcript or inline viewport, chat
state, composer. The `weave` binary in `../cli` runs it. Read the root `AGENTS.md` first.

The TUI is weave's interactive client (ADR 0038, which superseded ADR 0034's freeze), and takes
new features. It composes with Rex, the multiplexer it runs in (ADR 0018): in Rex a thread is a
transcript block over a composer block in one tab, which reports the thread's status (OSC 7501)
and how to resume it (OSC 7577), and uses Rex's pickers and actions where Rex has them. Outside
Rex it runs as one, fullscreen or inline. Every mode must keep working.

The TUI shows one thread at a time. Like Codex, it runs fullscreen by default: on the
alternate screen, `weave` owns the transcript (`transcript.rs`: retained cells that
reflow, scrolling, selection and copy, and Find, matched by `find.rs`), and folds the agent's
work as the app does (WVE-140): each run of tool calls into one row, a lone call too (`runs.rs`),
and each call in it to a one-row card (`ToolCallCell::card`: title and status, as the app's):
`ChatWidget` holds the
latest run until something other than a tool call or thought ends it, draws it live (one `Working`
row while the turn's latest), and dates entries with the journal's times (`handle_journal_event`).
Cards and run rows share a fill fainter than a prompt's (`style::work_row`); a click opens one
(live ones too, which stay open once committed), and Ctrl+T shows everything open. Inline mode
(`--no-alt-screen`, `[tui] alternate_screen = "never"`) keeps Codex's inline viewport,
with finished history in native terminal scrollback. Both modes must keep working.
In a Rex pane, on this computer's shared Host, a thread is two panes instead (WVE-258,
`[tui] split_in_rex`, default true; `ChatWidget`'s `ThreadPart`): the TUI started keeps the
composer, status line and what takes the composer's place, with no history, on the alternate
screen and drawn from the bottom (`ChatWidget::render`), and once a thread is
open places a transcript pane above itself (`rex.rs`, recorded in
`$XDG_STATE_HOME/weave/rex-transcripts.json`), `weave --resume <id> --transcript-for <block>`,
which writes the thread into Rex's own scrollback, inline, and draws only the live output. Rex
scrolls that smoothly while the composer stays put. The composer replaces the pane when it
changes threads, closes it on quitting and on `/reload`, which places it again with the weave
reloaded, and sizes its own pane to what
it shows, pasted images and the Vim composer's most rows included, with a row kept for the turn's
status (`ChatWidget::pane_rows`, `App::fit_composer`, `session.resize_pane`), at most two thirds of
the split (`Rex::fit`), asking once per size; the transcript pane
hands what's typed in it, and focus, to the composer, reports no program status, and quits when
the thread closes. The two act as one pane (WVE-262), since Rex can't group panes. Closing
either closes both: Rex ends a closed pane's program with SIGHUP, a second before killing it,
and the composer quits as when its terminal goes (`Hangup`), closing its transcript pane and
leaving the thread open; the transcript pane closes its composer unless the composer closed it,
which forgets it first (`Rex::close_transcript`, `Rex::kept_as_transcript`). Rex reports a move
only as a new view, but a pane that moves changes size, so once a pane's size holds
(`PAIR_CHECK_AFTER`) the composer reads the session's view (`Rex::pair`): it puts a transcript
pane that isn't directly above it back there (`Rex::bring_above`, `session.move_block`, across
tabs too), places a gone one again, and fits itself again after Balance Splits, which leaves the
split at exactly one half, a ratio it never sets, while a border the person drags stays. The
transcript pane quits if its composer's block is gone. Sending a prompt, a steer or a queued
message scrolls the transcript pane to its latest output in each Rex app showing it
(`Rex::scroll_to_live`): an app scrolls only its focused pane, so the composer focuses the
transcript pane, has each app run `client.scroll.bottom`, and takes focus back. The transcript pane folds work as the fullscreen transcript does, and
writes each run to scrollback as its closed row once it ends (`ChatWidget::folds_work`,
WVE-261); while the run is the turn's activity, the pane draws nothing of it, and the
composer's status line ends with the step its row would show (`ChatWidget::composer_step`),
cut to the pane's width. Ctrl+T in either pane opens the details, `weave --resume <id> --detail`
(`ThreadPart::Detail`: the inline pager, open from the start, quitting when it closes), in a Rex
floating layer over the tab (`Rex::show_detail`, `session.new_layer`). Rex no longer sets `REX_SESSION`, so `Rex::detect` names the session by
`REX_BLOCK`, which `rex -s` takes. The TUI that holds the composer (or the whole thread) also
tells the terminal how to bring it back after a restart, with the Program Resume Protocol (OSC
7577, `resume.rs`, WVE-254): `weave --resume <thread>` in the thread's directory, once the thread
has a conversation, on this computer's shared Host, and cleared when the person quits (not when
the terminal goes, nor on `/reload`). `weave-cli`'s `main` takes `OSC7577_TOKEN` out of the
environment before anything starts, so neither the Host nor its agents report in its place, and
gives it back to a `/reload`. Rex acts on it only under a trust rule in the person's `init.lua`:
`rex.set("resume.trust.weave", { command = { "weave", "--resume", rex.match.name } })`. A
resumed composer places its transcript pane again, replacing one left from before, which Rex
brings back as a shell.
The transcript pane marks the first row of each of the person's prompts with OSC 133 `A`
(`DisplayLine::prompt`), so Rex's prompt jumps (⌘↑, ⌘↓) go between turns; no other part does, as
a prompt mark ends Rex's `working` program status in its pane. It logs beside the composer's log
file (`weave.transcript.log` for `--log-file weave.log`), and `Tui::note_gap` logs, once each
time, the inline viewport ending above the bottom of a screen history has filled: the blank rows
sometimes left after a turn, not yet reproduced.
Rex resizes the transcript pane whenever the composer grows or shrinks, and moves its content
as it does, so the transcript pane keeps the rows it wrote last (`Tui::tail`) and repaints its
screen from them on every resize, live area at the bottom (`insert_history::repaint_tail`),
leaving scrollback alone. That holds only while the hidden cursor waits on the bottom row of a
full screen, which the pane keeps it on: Ghostty pulls rows back from scrollback as a pane grows
only with the cursor there, and adds blank rows at the bottom otherwise, and never trims the
cursor's row as a pane shrinks. Scrollback keeps the width its rows were written at, so a new
width, once it has held for a moment, clears the pane and its scrollback and starts its weave
again, which replays the thread at it (`AppCommand::Reload`). Rex opens a pane at its default
width and gives it the column's just after, so the composer passes its own in
`WEAVE_PANE_COLUMNS` (`rex::PANE_COLUMNS`), and the pane waits up to a second for it before the
thread replays. Rows with a background, sent prompts and runs, are filled to the pane's edge, in
scrollback as live. Rex may not have given a pane the composer starts the person's theme
when it asks for the terminal's colors, so the composer hands its own on in
`WEAVE_TERMINAL_COLORS` (`palette::INHERITED`), which the pane uses where its terminal is silent.

In `tui`, rendering follows Codex's look: `tool_call` maps ACP tool kinds onto
Codex's cells (exec, explored, patch, MCP), `history_cell`, `markdown` and `streaming` the
rest, each with a compact and a detailed (Ctrl+T) form; `markdown` draws Mermaid fences as text
diagrams through `mermaid` (Codex's `codex-mermaid` crate, a bounded subset of five families) and
TeX math as Unicode through `math` (Codex's pre-pass, which finds `$`, `\(`, `$$` and `\[`
before CommonMark takes their backslashes), each falling back to its source and turned off by
`[tui] mermaid` and `math`; their rows copy as their source (`LineSource::drawn`), and in inline
mode `commit_boundary` holds a table, a Mermaid or math fence and an open display equation out of
scrollback until it is complete; web links (`links`, after Codex's `terminal_hyperlinks`) ride
beside their rows as columns (`DisplayLine::links`) and become OSC 8 only in the fullscreen buffer
and the inline history writer, showing just their label where the terminal is known to open them
outside a multiplexer; `palette` probes the terminal's
colors (OSC 10/11) and `style` derives surfaces from them; the same probe asks whether the
terminal takes OSC 7501 (Rex's [Program Status](https://www.superlogical.com/rex/docs/build/program-status)),
and if it answers, `program_status` reports the thread there as one record with `app=weave`
and the thread's title (`ChatWidget::program_status`: `blocked`, with `kind` and the waiting
request's text, ahead of `working`; `done` or `error` from a live turn's end until the person
types or the terminal regains focus; `idle` after a cancel; `error` while the thread can't go
on; cleared on exit), while `notify` reports the thread's directory with OSC 7 and gives the
shell's back on exit (ADR 0018), each written only when it changes. Rex turns those records into
its notifications, tab badges and sounds (Settings › Notifications › Program Activity), so in
Rex (`TERM_PROGRAM=rex`) the TUI's own notifications send nothing, neither OSC 9 nor the bell
(`NotifyMethod::Terminal`, WVE-263); `highlight` wraps syntect and
two-face; `footer` and `status` are the bottom pane (the status line's `host` item names the Host a thread
on another computer is on, through the Dispatcher, `Connected::host`, and is empty otherwise); `elicitation` draws forms and URL
elicitations there, each choice a numbered list of its options with their descriptions (Space,
a digit or Enter picks; picking again, Backspace or Delete clears unless it's required), with
the free text an agent's question carries (`conventions::companion_of`: Claude's Other, which
answers in place of a pick or joins a multi-select's, and Codex's note, sent with the pick) as
its last row, typed into in place, and the answer the fields the agent asked for (WVE-155); `composer` is the input, with `vim`
(after Codex's composer Vim mode) editing the same text in the opt-in Vim composer, and
`thumbnails` the draft's pasted images above it and, in the fullscreen transcript, each
message's under its text, drawn through `graphics` (the Kitty graphics protocol's Unicode
placeholders: each image is sent once, and its cells are text, so they diff, move and reflow
like any other; the startup probe asks only Ghostty, kitty and Rex, outside tmux and Zellij,
whether they draw them). An image's `Slot` (its id and thumbnail) is shared by the draft and
the transcript, so a sent image is neither decoded nor sent again; images from the journal
are decoded one at a time off the UI thread, and the transcript holds the newest 64;
during a turn Enter steers it when the Host and the agent can (`ChatWidget::can_steer`; not the
agent's slash commands) and queues otherwise, and Tab always queues, as in Codex; a Host that
lists `queue` holds the queue (WVE-107): queued messages go to `queue/add`, the queue shown is
the Host's, every client's prompts in it (`set_queue`, then `queued`/`unqueued` events, with the
state covering a replay), the Host starts them, and Esc takes this client's own back with
`queue/remove`, leaving the rest paused, which `/queue` resumes; messages sent while a thread
opens are kept here and go to the Host once it's open (`send_kept_messages`);
`/new`, `/reload`, `/exit` (`/quit` too), `/rename`, `/subagents`, `/thread` and `/update` are
the TUI's own slash commands (`/thread` opens `thread_panel`, the thread's status in place of the
composer: its MCP servers as the Host reports them, from `ThreadState` and `thread/changed`,
with a pointer to the agent's own `/mcp` when it offers one, WVE-160, and its worktree's
terminals from `terminals/watch`, which the panel manages, WVE-167: in Rex, `rex` shows each in a
pane of its own running `weave terminals attach`, to the right of the TUI and then stacked
below, focuses, hides and records them in `$XDG_STATE_HOME/weave/rex-panes.json`, all off the
UI thread, and Alt+1 to Alt+9 show one; outside Rex the panel reads a terminal's screen into the
transcript and types into it; a `closed` event naming another client quits the TUI, hiding its
panes and closing its own when it's alone in its tab, ADR 0025), offered with the agent's and handled locally (`/exit` and Ctrl+C twice quit
closing the thread once nothing else needs it, if its agent can load or resume it again, while
Ctrl+D quits leaving it open in the weave Host (WVE-159);
`/reload` ends the TUI and the CLI execs its own
binary again with `--resume`; `/rename <title>`, offered when the Host lists `thread/rename`,
sends that in place of the agent's own `/rename`, and the `renamed` event titles the thread;
`/update`, in `updates.rs`, runs `agents/update` and then `thread/reopen`, or opens a new
thread in place of a blank one,
and `/update dismiss` hides a version's notice, kept in `$XDG_STATE_HOME/weave/updates.json`). The app follows the active thread's journal position (`app.rs`): an attach's
answer arrives in order ahead of its replay, events up to the journal head it gave are
replayed history (no notifications, no turn state), and the TUI's own prompts are known by
their turn origin's `clientId`. When the Host goes away, the app reconnects through the
CLI's `Reconnector` (which never starts a Host) and attaches again after its position, so
only what it missed arrives, and `/reload`s itself if the new Host speaks another protocol
version; `subagents` shows ACP subagents as Codex shows its own, each subagent thread in a chat of its
own that the parent routes updates to; the fullscreen transcript's compact view draws their rows in
the parent as one line each, the title alone on a run row's fill (`event_row`), and Ctrl+T and
inline mode in full. `ChatWidget` stays free of I/O: it turns
Host events (`events.rs`), keys and mouse input into transcript cells and `AppCommand`s
(answers to pending requests included), so it is tested without a terminal, in both screen
modes. Terminal mechanics (`custom_terminal`, `insert_history`) are tested on a vt100
backend. Untrusted agent text reaches the terminal only after control characters are
stripped.

For live TUI checks inside cmux, split a pane
(`cmux new-split right`), drive it with `cmux send`/`cmux send-key`, and read it with
`cmux read-screen --scrollback`. `cmux send` splits escape sequences, so simulate mouse
input under a private tmux server instead (`tmux -L <name> send-keys -H <bytes>`), with
`SSH_CONNECTION` set so copying goes to OSC 52 rather than your clipboard. In Rex,
`rex block call -s SESSION -b BLOCK program_status` and `pwd` show what the TUI reported.
