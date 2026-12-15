# The weave app

This directory owns the weave app: a client of the weave Host for the Mac, the iPad and the
iPhone, which it reaches through the Dispatcher it pairs with (ADR 0030, WVE-196), built with
React in one Tauri shell (`src-tauri/`; ADR 0032 for the Mac, WVE-204, and ADR 0033 for the iPad
and iPhone, WVE-221, which Capacitor served until then, ADR 0015).
It is Alpha, brought back from commit `e30f6e93`, chat-first. Work is tracked under WVE-91; read
the live issue and the spec, `docs/specs/wve-91-host-client.md`, before implementation, and use
the repository's pinned Linear CLI and tracker conventions from `../docs/agents/issue-tracker.md`.

WVE-199 reworks it, and WVE-203 did the middle of that: the app lists the person's Sessions,
under their Projects, and shows one as tabs of Blocks, laid out from the document its Host keeps
(ADR 0031). Terminals are drawn in the page by libghostty-vt in WebAssembly (WVE-205), on every
device since WVE-221. The
person's Bots are in the list above the Projects, each opening as the Session at its home
(WVE-178, ADR 0028 and ADR 0031 as it settled them). Still to come: Block types of the person's
own (WVE-206).

Settings → Connections (WVE-283, WVE-117) reads `connections/list` only while the panel is open.
Use the `webhooks` feature check. Keep keys and setup on the Dispatcher. The `inbox` UI
check also captures connection health on all three layouts.

## Boundaries

- The app is a remote client of the Host (ADR 0010). It speaks the Host protocol
  (`../docs/specs/wve-85-host-protocol.md`, `../docs/specs/wve-90-remote-clients.md`)
  and never ACP or MCP; ACP's content arrives as the Host protocol's payload.
- It pairs only with the Dispatcher, from `weave pair`'s QR code
  (`weave://pair-dispatcher?url=…&code=…`), lists the person's Hosts from it (`hosts/list`), and
  reaches each through a connection the Dispatcher carries, terminals' streams included (ADR 0030,
  `../docs/specs/wve-175-dispatcher.md`, "Devices reaching Hosts"). It never connects to a Host
  directly, and has no fallback while the Dispatcher is away: it says so and shows the Hosts it
  last listed. It keeps one pairing.
- In the app's shell the Rust core opens every connection and proves the device itself, with its
  key in the Secure Enclave, then relays it to the page, which speaks the Host protocol and the
  Dispatcher's API on it as anywhere else (`src/host/routes.ts` is the seam, `src/mac/routes.ts`
  the shell's side, the iPad's and iPhone's too). The page never holds the key nor asks for a
  signature. On the iPad and iPhone the core keeps the pairing in the app's own directory.
- The Mac is the exception for its own Host (ADR 0032, WVE-204). Its core reaches this
  Mac's Host over its Unix socket, as local clients do (ADR 0030), with or without the Dispatcher,
  and every other Host through the Dispatcher. The Mac shares the pairing and
  Secure Enclave key the computer's CLI keeps (`weave dispatcher connect`,
  `~/.local/state/weave/client/`): it's one device to the Dispatcher, and forgetting the
  Dispatcher in the app forgets the CLI's pairing too.
- Use the glossary's terms (`../CONTEXT.md`): threads, Hosts, directories, turns, steers,
  pending requests. A Session is ADR 0031's, not a thread. The code says thread too (WVE-200),
  and keeps session for ACP's names and payloads. Alpha's Threads, Connections, Workspaces and
  archiving are gone.
- Portal, Workspaces, the Host Browser, the Client Browser and Electron stay in history. Bring
  something back only when an issue asks for it. Terminals came back in WVE-153 (ADR 0022), and
  since WVE-203 each is a Block in its Session's layout. Surfaces (WVE-183) went with Capacitor
  (ADR 0033).
- A Session's layout is every device's (ADR 0031): what changes its tabs and Blocks goes to
  the Host (`sessions/set`), under the revision it was made on, and is made again on what another
  device saved first. Which tab is in front, focus and zoom are the device's own
  (`src/session/view.ts`) and never written to it. A Block is docked in its tab's tree, alone in
  its place, or floats over it, where it can be minimized: none is behind another. Closing a
  Block closes its thread, which can be shown again, or ends its terminal; nothing is placed for
  the person, so what a Session has that no Block shows is offered in New Block, under From this
  directory.
- Nothing leaves a tab empty but a Session's last (WVE-228). A tab is made by its first Block: +
  and ⌘T open New Block aimed at a new one, and a Block alone in its tab isn't moved to another.
  A tab goes with its last Block, and a layout read with empty tabs among others shows without
  them (`withoutEmptyTabs`). A Session ends with its last Block (`sessions/end`), whether that's
  closed, removed, or a terminal that exited, when it holds nothing else: open threads or
  terminals no Block shows keep it, with its empty tab, to be shown or ended by hand, and closing
  that empty tab ends one that holds nothing. A layout can arrive before the terminals it names.
  Replay terminal changes received while opening the watch, and confirm a missing terminal on
  the same Host, scope and layout before pruning its Block or ending the Session. It asks only
  where closing asked already, for something busy, and says there that the Session ends too.
  Only the device that took the last
  Block out ends it, never one that merely shows an empty layout, as while a Session is being
  started; not a Bot's, and not on a Host without `sessions_end`. A change still to save when its
  Session ended elsewhere is dropped, not saved as a new Session (`host/sessions.ts`).
- For native Threads (WVE-310), `model.native` exposes the paired Dispatcher's
  inventory and independent views. The app uses the v2 contract and generated
  schema in `../protocol/thread/`. Only the directory can create Threads. A
  `weave.native-thread` Block stores only its Thread ID. Never include it in
  `sessions/add` or close the Thread on unmount. Manage the optional home
  separately and show the original tool proposal when the person approves.
- For local Host Blocks a Session holds what was given a Block in it, and what its threads started (ADR 0031, WVE-203):
  its Host keeps that (`sessions/add`, `OpenSession.own`), and the app has it count whatever a
  local Block shows (`session-view.tsx`). A thread started from a schedule is in no Session,
  whatever its directory. The app offers it in New Block, under From this directory, after the
  Session's own. Thread alerts, counts and `weave://thread` links go by `ownThreads` and
  `threadSessions` (`src/session/sessions.ts`), which count a Bot's current thread as the
  person's too. The shared inbox (WVE-279) can also show a request outside a Session.
  Inspect it with `thread/attach` using `observe` and show only the live card, leaving the
  layout and membership alone. On a Host from before `sessions_add`, everything in a
  Session's directory still counts as its own.
- New Bot on a Dispatcher with a native directory creates a named Thread.
  Use the same conversation and Block as any native Thread. `?mock=native`
  and `bun run ui:check --flow named` exercise this path.
- A legacy Host Bot is a Session of its own kind (WVE-178): the one at its home on its Host
  (`botDirectory`, `botSessionKey`), which the Host keeps as any other and knows nothing of. The
  app lists it under Bots only (`sessionSummaries` leaves it out, `botSessionKeys`), and as an
  ordinary Session once the Bot is removed. On screen it has one tab and no tab bar, the Bot's
  name and state in its place (`bot-heading.tsx`), and the Bot's Thread Block locked at the top
  left (`lockedBlock`, the first docked Block of the first tab): not closed, dragged, floated,
  minimized or swapped, nothing dropped before it, to its left or above it (`botAllows`), its
  thread not deleted from its menu, and no second thread, new tab or tab commands offered. Other
  Blocks dock to its right or below it, or float. Whenever the Bot's current thread isn't the one
  there, as after a new thread or another device's write, the device showing the Bot writes the
  layout so again (`botLayout`, in `session-view.tsx`), the Block that leaves taking its thread
  with it, running. A device that hasn't the Bot open doesn't, so the document may lag until one
  does. A Bot's avatar (WVE-223) is its emoji on its colour
  (`bots/bot-avatar.tsx`, which has the colours' Mocha values), in its row, atop its Session and on
  its page, where it opens the picker on a Dispatcher with `bots_avatar` (`canSetBotAvatars`); the
  emoji and colours offered and what counts as a typed emoji are in `bots.ts`. The Bot's logic is
  in `src/session/bots.ts`, with no I/O, and its views in
  `src/components/bots/`: keep it there, and keep `SessionView`'s Bot branches to what its `bot`
  prop needs.
- Projects are the Dispatcher's (ADR 0031), and the app manages them as `weave projects` does
  (WVE-220): Add Project registers a directory, as its repository when its Host says it's in one
  (`worktrees/list`, the primary worktree and remote), offers a clone to the Project that has its
  remote on another Host, and says when the directory is a Project's already; a Project's heading
  has a menu (a long press or right-click) to rename it, add or remove a Host's location, and
  remove it. The rules are in `src/session/sessions.ts`, with no I/O. The Dispatcher has no
  `projects/watch`: the store puts each answer in its list, and another client's change shows on
  the next refresh. Nothing is offered to a Dispatcher without `projects` (`canManageProjects`).
- New Session starts from a Project (`new-session-dialog.tsx`): the Projects, most recently worked
  in first, then Add Project and Other directory; a Project gives the Host and directory, so it
  asks only which Host when the Project is on several, which worktree, and what to start with, an
  agent's thread or a terminal (`startTerminal`, whose Block is the Session's first). New Block
  (`session/new-block-menu.tsx`, WVE-229) is a menu, with no search, at what opened it: a Block's
  split, the tab bar's +, the empty tab's button, or over the Block with the keyboard when a key,
  the menu bar or the palette opened it. It has New thread, a submenu of the Host's agents, New
  terminal, Reopen thread (the closed threads) and From this directory (the Session's own that no
  Block shows, then what else is open in the directory), the last two only when they have
  something. ⌘N in a Session starts a thread with the agent used last, without asking. What the
  device chose last (agent, terminal or thread, the Host outside a Project) is the default next
  time (`src/app/last-choices.ts`), the device's own. Keep these to titles and labels.
- For a Git Project, the New Session form offers Local or New worktree. Git writes wait until
  Start. See `src/components/use-worktree-choice.ts` and `src/session/worktree.ts`. A retry
  after a partial launch rechecks the existing checkout. Never remove it to retry. Recheck
  a chosen checkout and branch before starting, even if the picker is still open. Recover a
  failed first send in the new thread without replacing newer text or crossing a pairing.
- A Screen Block (ADR 0040) shows one chosen window or the Host's dedicated Virtual Desktop.
  Only an explicit choice on this device starts a stream. The shared layout holds neither
  credentials nor control. Keep a virtual desktop failure separate from single-window fallback.
  The Host must never share a physical display. Use `?mock=desktop` for simulated pictures.
  `visible-screens.tsx` keeps each visible Screen attached across changes to the Block tree.
  Keep this lifetime tied to visibility. The last disconnect restores the desktop's windows.
- An App Block (ADR 0042) keeps one window for its Session between viewers. Use
  `?mock=apps` for two windows from one process in different worktrees. `⌘⇧A` lists
  windows on explicit request. Save the Block before `screens/keepWindow`. A saved
  layout or reconnect never issues that request on its own. `app-window-views.ts`
  remembers a choice for one exact assignment in this app only. Closing or replacing
  that Block releases it on the Host. A disconnect only stops this viewer. Control
  always starts off. After a permission error opening an assigned window, read access
  without prompting. If both grants are present, retry attachment once with the original
  binding. When the assignment is gone, offer a new selection.
- Everything the person does to a layout is a command (`src/app/commands.ts`): keys, the Mac's
  menu bar, a Block's menu and the palette run the same ones. Add to the table there, and handle
  it with `useCommand` in the component that can do it. Palette aliases are for an explicit
  `>` search only. Keep exact titles ahead of group names and aliases out of external links.

## Finding and acting on work

For WVE-279, `src/host/inbox.ts` watches the paired Dispatcher's inbox. Home and the
palette use `src/session/inbox.ts` to list individual requests where supported and keep
thread summaries as the fallback. A `weave://inbox/<id>` link and a Mac request alert both
check the exact item and its Host request again. Mark seen only for the actual visible
card in a focused window. Never infer it from Bot read state or thread attachment.
For WVE-281 show `expiresAt` on the inbox row and match the live Host, thread and
pending ID for the card. The Host decides expiry. The Bot page describes the policy
for new threads, which the person sets with `weave bots add/update --otherwise`.

For WVE-282, Settings → Notifications changes shared per-category rules. Keep the
device opt-in separate. Use the Dispatcher's `alertAt` for Mac alerts. Fetch a private
review reason only in its dialog. Seeing a notice and dismissing it are separate actions.
Leave muted decisions visible in their threads. Ordinary completions stay quiet.

For WVE-280, a tap on an iOS push follows the same path. `Push.h` and `src-tauri/src/push.rs`
keep the last tap until the page is ready. `src/mac/push.ts` asks permission only on Enable,
and `src/host/push.ts` forwards registration changes over the pairing. Never persist a token
on the client. The approved development build uses `WeavePushEnvironment` of `sandbox`
in `Info.ios.plist` and a signed `aps-environment` of `development`. The build and install
scripts check both in the exported IPA. A distribution build would need `production` for both.
Keep the APNs signing key on the Dispatcher. With it configured and unlocked, leave
one request unseen through the grace period and tap the alert on a signed iPhone. Open a
second request on another device before 30 seconds and check the phone stays quiet.

Home, search and the next waiting request share `src/session/work-index.ts`. Index only the
current Dispatcher's own summaries and explicit local Project links. A result's actions belong
to that destination even when a different Block has the keyboard. `⌘K` opens the palette and
`⌘↩` opens actions. `⌘⇧U` visits a waiting request, `⌘⌥N` opens New worktree, `⌘F` finds
within a thread or terminal and `⌘⇧O` opens the thread outline. On a phone, Home is on the
bottom rail. The optional Mac menu bar item shows a count with no work titles. See
[the WVE-276 guide](docs/specs/wve-276-daily-work.md) for the main workflows.

Open an external link through `src/app/external-links.ts` only on an explicit action.
`platform().openExternal` reaches the shell's `open_external` on every Apple device.
Keep link confirmations for agent content and keep full authorization URLs out of logs.
Do not rely on `window.open` in the shell. The iOS web view drops new-window requests.

## Layout

| Path | Owns |
| --- | --- |
| `src/app` | The controller seam (`app-controller.ts`), the platform seam beside it (`platform.ts`: what differs between the Mac, the iPad and iPhone, and a browser; keep Tauri's imports on the shell's side of it, in `src/mac`, so a browser stays a shell of its own), the commands and their keys (`commands.ts`), what this device chose last when it started something (`last-choices.ts`), which of the sidebar's views it shows and which headings it collapsed (`sidebar-view.ts`), what the app works out from the listed threads (`thread-list.ts`), read state (`thread-read-state.ts`), the mock and Host controllers, and hooks. |
| `src/session` | A Session's layout, with no I/O: the document's tree operations (`layout.ts`, `replaceBlock` among them), the Block types' names and props (`blocks.ts`), each device's own view of a layout (`view.ts`), the Sessions there are, under Projects or Hosts, and the tabs that have threads, for the sidebar's Threads view, from the layouts the Hosts list (`sessions.ts`, `threadTabs`, with the Dispatcher's rule for which Project a directory is in, a directory as a Project's location and the Projects a clone may join, and a Bot's Session at its home), and Bots (`bots.ts`, WVE-178, WVE-265: a row's state, most pressing first, away, needs you, working, unread — synced via the Dispatcher's `lastMessageAt` vs `lastReadAt` when `bots_read` is offered, else this device's own — or idle; its single-line last-message subscript `botRowSubscript` and right-edge state dot; the selection that names a Bot, `bot:<id>`, apart from a Session's key; the Bot's Thread Block and what may be dropped around it; its earlier threads; and the threads its threads started elsewhere, by Project or else by Host). The Sessions are the ones the Hosts keep (`sessions/watch`): the app makes none up from the threads listed, and a Host makes none itself, so a directory shows once a client starts a Session there, which its first Block does. Ending one (a tile's menu, the End Session command, or its last Block leaving, WVE-228) is its Host's to do, for good, and offered only on a Host that closes what's in it (`sessionsEnd`). |
| `src/host` | The Host protocol's and the Dispatcher's generated types (`protocol.ts`, never edited by hand), the Host connection (`connection.ts`), the Dispatcher's API and the connections it carries (`dispatcher.ts`), the pairing (`storage.ts`), device keys, journal following, the store behind the Host controller (`host-store.ts`), and the Sessions the Hosts keep, with the layout changes still to save (`sessions.ts`). The store keeps the Bots from a Dispatcher with `bots`: watched with `bots_watch` (`bots/watch`, its notifications through `DispatcherConnection`'s `onNotification`, those that come before the answer made again on it), else listed on each refresh; New Bot only with `bots_home` (`canAddBots`). It adds, changes, removes, sends to and starts a new thread for a Bot, and lists and changes its schedules, through the Dispatcher's API, its refusals in the Dispatcher's words; and shows an earlier thread to read beside what's on screen (`peekThread`), opening it in its agent if it was closed and closing it again once nothing needs it. |
| `src/chat` | The ACP transcript (`acp-transcript.ts`, which keeps how each turn ended, `turnEnds`), its agent-conventions seam (`conventions/`: `tool-call.ts`, `thought.ts`, `elicitation.ts` — the only place the app reads conventions beyond ACP's wire schema, with clean ACP text-floor fallback, WVE-268), its flat Turn-to-`TimelineRow[]` projection (`timeline.ts`), and its views (`chat-pane.tsx`, `work-log-view.tsx`, `tool-call-view.tsx`, plans, subagents, elicitations); the recorded journals its tests read (`fixtures/journals`, followed by `fixtures/recordings.ts`). A finished turn folds to its prompt, a flat `WorkLogView` row ("Worked for 2m 17s · …", or "Continued for …" after a steer, or "You stopped after …" when cancelled) and its final message, while pinned items (compactions, diagnostics, pending permissions, pending/answered elicitations, running subagents) emit as top-level sibling rows and failed turns stay open; opening a `WorkLogView` shows flat 1-line trace steps with `ToolKind` icons and expandable per-tool details. Which logs are open is the pane's alone, and gone once it closes. The `narrate*` journals record a turn finished, steered, stopped and failed for them. |
| `src/components` | The shell (`app-shell.tsx`, with the toggle for the list in the list's top rail while it shows and in the Session's while it's hidden; Home shows requests, pins and recent work when no Session is selected), the list of Sessions (`session-list.tsx`: the Bots, then under a divider one of two views (WVE-231), which a pill of two at its foot, in the tab rail's style beside Connections, switches between. Sessions: the Projects, headed "Projects" with Add Project as an icon there (WVE-223), their Sessions under each, then "Hosts", every Host the Dispatcher lists, with each Session of its own no Project has, by name alone; a Project's icon is green and a Host's peach, wherever one is shown; a heading (`group-heading.tsx`) has a chevron at the end of its row, before its +, and collapses on a click, with a dot for what it hides, but a Host with no Session of its own has no chevron and nothing to fold. Threads: a tile for each tab that has a Thread Block, under no Project or Host, the most recently active first, which opens its Session with that tab in front, and is marked while it is; a Bot's Session isn't in it. Its top rail has the filter's button and no New Session: a heading's + starts one there, and the command one anywhere. Its filter is closed on every launch until its button opens it, cleared when it closes, filters either view, and looks inside what's collapsed), a Session on screen (`session/session-view.tsx`: the tab rail, the tabs as pills in a pill, each with its first Block's type's icon, where a tab is renamed in place and closed, and dragged along the rail to another place among them (`session/use-tab-drag.ts`, WVE-232: the layout changes once, when it's let go; Move Tab Left and Move Tab Right are the commands), and after them a + that asks for a new tab's first Block, and takes a Block dragged onto it into one; New Block for what's not shown, a button only in an empty tab, else from a Block's splits, the keys, the menu bar and the palette; closing, and the iPhone's one Block at a time; `session/tab-blocks.tsx`: a tab's docked Blocks, rounded and 8px apart, and the persistent rail above every Block. The Block's own tools precede the shared controls at the right (split right, split down, float, zoom when the tab has more than one Block, More and close, with dock and minimize for floating Blocks). At narrow widths the controls that do not fit move into that Block's More menu. `src/app/block-commands.tsx` connects each rail to its own mounted actions for Changes, outline, Find and composer focus. Only the focused Block supplies the keyboard and palette handlers. The rail's name and empty space drag a Block onto another's edge to dock beside it or its middle to trade places. Double-click the name or use More to rename it where the Block allows that. On iPhone the rail switches between Blocks when the tab has several, and the tab picker opens the list of tabs, Rename, reordering and closing. It also has the edge around the Block with the keyboard when the tab shows others, edges to drag, floating Blocks, and the names of those minimized at the bottom right; `session/blocks.tsx`: how each Block type draws and what its menu offers, and the text floor for one the app doesn't have), the Bots (`bots/`, WVE-178: the group in the list, `bot-list.tsx`; a Bot on screen, `bot-view.tsx`, its Session through `SessionView` with `bot`, or before its first thread an empty conversation whose first prompt goes through `bots/send`; its heading; its page, `bot-page.tsx`, with what `bots/update` changes, its policy shown only, its schedules, recent runs and wake-ups in `bot-schedules.tsx`, explicit schedule creation in `new-schedule-dialog.tsx` and a shortcut to ask the Bot in chat, its earlier threads read in `thread-reader.tsx`, the threads it started elsewhere, each given a Block in its directory's Session when tapped, which `app-shell.tsx` makes if there's none (`bringIn`), New thread and Remove; and New Bot, `new-bot-dialog.tsx`: name, job, a connected Host and its agent), Projects (`add-project-dialog.tsx`, and `project-heading.tsx` for a Project's heading, menu and what it asks first), New Session (`new-session-dialog.tsx`) and New Block (`session/new-block-menu.tsx`), the fields they share (`fields.tsx`, `use-worktree-choice.ts`), a thread (`thread-view.tsx`, which has no header in a Block: the rail renames it, and the rail's menu asks it for its status or deleting, `askThread`), the command palette, the banner and dialogs, and the thread's status sheet (`thread-status-sheet.tsx`, WVE-160: its MCP servers, from the thread's menu); `ui` and `ai-elements` are shadcn and AI Elements components. |
| `src/lib/message-scroller` | The transcript's scroller, shadcn/ui's `MessageScroller` kept as the app's own (WVE-235): it holds a turn in the frame its content resizes, glides to follow a reply, and brings a turn back to the top as it folds. Its `README.md` says what weave changed from upstream; carry later upstream changes over by hand. |
| `src/markdown` | What agent Markdown renders as beyond Streamdown's defaults (WVE-122), kept inert: no script, no fetch, no navigation without consent. `MessageResponse` (`src/components/ai-elements/message.tsx`) puts it together. |
| `src/screen` | Screen Block video, letterboxing, local surface placement and scoped input. `src/components/session/screen-block.tsx` owns the UI. `src-tauri/src/layers` draws this Mac's surfaces. Test a paired stream with `weave-fake-screen` and avoid listing the person's windows. |
| `src/terminal` | Terminals (WVE-153): what the app shows of a terminal, the states one on screen goes through, and the font size this device keeps (`terminals.ts`). A terminal's name follows what's in it (its title, else the command running, else its directory), so the app renames none and shows no `label`. A terminal's Block is in `src/components/session/blocks.tsx`. |
| `src/terminal/web` | The terminal, drawn in the page (WVE-205): libghostty-vt in WebAssembly (`core.ts`, whose struct offsets are `wasm/terminal.c`'s), the stream as the page speaks it (`stream.ts`), the canvas with its keyboard, mouse, touch, selection and links (`view.ts`, `keys.ts`, `links.ts`; a tap brings a software keyboard, which WebKit gives only to a field focused in the tap's own click, a drag scrolls and glides, a hold selects a word, and the keys a software keyboard lacks are a bar under the terminal, in `blocks.tsx`, whose taps leave the keyboard where it is), the module and fonts every terminal shares (`runtime.ts`), and the hook that keeps a view attached (`use-web-terminal.ts`). `generated/` is built and ignored. A frame's arrays are views of the module's memory: read them before the next call on any terminal. |
| `wasm/terminal.c` | What sits between libghostty-vt and the page, in the same WebAssembly module: a screen restored, written and read back as rows of cells, and keys, the mouse and pastes encoded by the modes the screen is in. No libc and no imports. |
| `scripts/ios.ts` | Builds the iPad's and iPhone's app with Tauri, and installs it on a device or in a simulator. |
| `scripts/dev-stack.ts` | A dev Dispatcher with a dev Host joined to it, to pair a simulator or `mac:dev` with by hand. |
| `src/mac` | The shell's side (ADR 0032, ADR 0033), the Mac's and the iPad's and iPhone's: the connections the core relays, its routes and the pairing, which on the Mac it shares with the CLI (`routes.ts`, with `onMac` and `onIos`), `weave://` links, and on the Mac the menu bar, which lists the app's commands, and notifications (`shell.ts`, `notices.ts`, and `notify.ts` for a terminal's program's), and the page the terminal check opens (`terminal-check.tsx`). |
| `src-tauri` | The Tauri shell, for the Mac and, built for iOS, the iPad and iPhone (`gen/apple` is the Xcode project `tauri ios init` made, kept in the repository; `Info.ios.plist` adds to its Info.plist): its Rust core (`src/core.rs`: this Mac's Host on its socket, the Dispatcher with `weave-host-client`, pairing), the relay to the page (`src/relay.rs`), terminals' streams, which the page opens as WebSockets on a loopback port and the core passes through to the Host's (`src/terminals.rs`), the Mac's menu bar, with the commands the page tells it (`src/menu.rs`), the window, links, notifications and the clipboard (`src/lib.rs`, where what's the Mac's alone is under `cfg(desktop)` and a device's under `cfg(mobile)`: no menu, no socket to a Host of its own, and which device it is told to the page before it loads), and the terminal check's files (`src/check.rs`). A crate of its own, outside the repository's Cargo workspace, with its own lockfile and `target/`. `tests/relay.rs` runs the core against a dev Host and a dev Dispatcher, terminals' streams included when the holder is built. |
| `scripts/mac.ts` | Builds the Mac app in release, signs it, and installs it in `~/Applications`. |
| `scripts/mac-terminal-check.ts` | Runs the built Mac app on one terminal of a dev Host and checks what it draws and how fast. |
| `scripts/ghostty.ts` | Builds libghostty-vt for wasm32 at the holder's Ghostty pin (`../holder/ghostty.toml`), once per pin, links `wasm/terminal.c` with it, and puts the module and fonts in `src/terminal/web/generated/`; the shell's builds run it first. |

The UI reads one `AppController`: `useHostController` from the Dispatcher and the Hosts it
lists, or `useMockController` from fixtures with `?mock=`. Keep components free of I/O: they take
the model and call actions. Until the app is paired with the Dispatcher, `AppShell` shows the
pairing screen (`pair-dispatcher.tsx`). Several threads are on screen at once: the Session's view
says which (`showThreads`), the model has each (`open`), and what's done in one names it
(`forThread`, or `threadController` for a component that reads one thread). What fails in a thread
is said in its own Block (`threadErrors`, by thread key, WVE-219), under its banners, until it's
dismissed or tried again, and so is what its agent tells the person outside the conversation
(`threadNotices`, from `thread/notice`, WVE-230), which the Host doesn't journal, so the store
keeps the last few while the Block is on screen; `model.error` is for what has no thread or no Block left to say it in:
pairing, listing, a Session's layout, and closing or deleting a thread, whose Block leaves as it's
asked. A Host's refusal reads as its `data`, the reason, not JSON-RPC's name for the code.

The Host protocol's types, and the Dispatcher's API beside them, come from the Rust
(`../protocol/tests/schema.rs`). After a protocol change there, regenerate them, and never edit
`src/host/protocol.ts` by hand.

## Commands

Run from `app/`, with Bun 1.4.3:

```bash
bun install
bun run check                # tests, type check and build
bun run dev                  # http://localhost:5174/?mock=thread&idiom=phone
bun run ios:build            # release build for the iPad and iPhone, signed for development; -- --simulator for a simulator's
bun run ios:install -- --device <udid>   # install and launch it (`xcrun devicectl list devices`); or --simulator <name>
bun scripts/dev-stack.ts     # a dev Dispatcher and Host to pair a simulator with: prints the URL and a code
bun scripts/protocol-types.ts            # regenerate src/host/protocol.ts from the Host's schema
bun run mac:dev              # the Mac app around Vite's dev server, reloading as you edit
bun run mac:test             # the core's tests (a dev Host and Dispatcher) and clippy
bun run mac:install          # release build, signed, in ~/Applications; -- --open to open it
bun run ghostty:web          # the terminal: libghostty-vt in WebAssembly, into src/terminal/web/generated
bun run mac:terminal-check   # the built app on a dev Host's terminal: what it draws, a flood, a key to its frame
bun scripts/record-journals.ts [name…]   # record the transcript tests' journals from a dev Host
```

The `*.host.test.ts` files run the client against a dev Dispatcher and dev Hosts that joined it
(`src/host/testing/dev-dispatcher.ts`, `dev-host.ts`): the debug `weave` and fake agent in
directories of their own, never the installed Host or the person's Dispatcher, with the fake agent
as `fake`, as `fake-minimal` (no steering, no images) and as `fake-auth` (needs signing in). The
store pairs with the dev Dispatcher and reaches the Hosts through it, as the app does. The dev
Dispatcher runs `weave dispatcher run --listen 127.0.0.1:<free port> --url ws://…`, so turning its
WebSocket on makes no Tailscale Serve entry: keep it that way, and check `tailscale serve status`
is unchanged after a run. They skip unless the binaries are built: `(cd .. && cargo build -p
weave-cli -p weave-fake-agent -p weave-holder -p weave-fake-screen)`; the holder gives the dev Host terminals. They run
in Vitest's `node` environment, since happy-dom's WebSocket fails the upgrade.
`bots.host.test.ts` (WVE-178) adds Bots there, each Bot's home under the dev Host's directory,
never the person's `~/bots`. `src/host/bots-store.test.ts` runs the store's Bots against a
scripted Dispatcher, `src/session/bots.test.ts` the rules in `bots.ts`, and
`src/components/bots/bots.test.tsx` the list, a Bot's Session, its page and New Bot on the mock
controller, whose `list` scenario has a Bot for each way a row shows.

The transcript's tests read journals recorded from a dev Host (`src/chat/fixtures/journals/`).
Record them again with `scripts/record-journals.ts` after the Host or fake agent changes what it
journals, and review the snapshot's diff.

Use `?mock=native` to exercise an approval during a home move. After building,
run `bun run ui:check --flow native` and repeat with `--browser webkit`.
With the workspace debug binaries built, Node available and dependencies
installed in `durable/`, `bun run test src/host/native.host.test.ts` pairs an
isolated device and Dispatcher with local workerd. It tests two viewing
Sessions and sends the synthetic home's end separately to the owner. It
uses a deterministic model and makes no cloud requests.

`?mock=` picks a fixture scenario (`list`, `thread`, `running`, `unreachable`, a Host the
Dispatcher can't reach, `offline`, the Dispatcher itself out of reach, `banner`, `empty`, a
Dispatcher no Host has joined, `unpaired`, the pairing screen, `markdown`, the fake agent's rich
Markdown reply, `terminals`, a thread with its worktree's terminals to place, and `session`, a
Session someone arranged: two tabs, Blocks docked side by side and one above another, a floating
terminal, a minimized thread and a Block of a type the app doesn't have), `desk` (two threads side
by side), `inbox` (two permissions in one thread and a question outside a Session), `review` (transcript and changes), `screens` (window failure states), `apps` (App Blocks) and `desktop`
(a dedicated display simulated with generated frames). `?idiom=phone` or `?idiom=pad`
stands in for the device in a browser, since the layout follows the device, not the window's width.
The Mac and iOS debug builds also accept a launch argument, e.g. `--mock=desk` or
`--mock=desktop`. With `--mock` alone the app shows Home. These runs use the actual WebKit
shell with fixture data and no Host connection. Use a test bundle or simulator for UI checks
that change device preferences. A release build ignores these launch arguments.

Use `bun run build` followed by `bun run ui:check` or `bun run ui:check --browser webkit`
to replay Home, worktree creation, search actions and aliases, focus and shared controls across
Blocks, chat, Bot schedules, App Block ownership, app selection and desktop controls against
built fixtures. The running Thread check covers both motion preferences. The desktop check
also tracks the same canvas through zoom, float and dock on Mac. The harness serves
only the selected fixture and its bundled assets in a new browser context. It starts no
server and never pairs a Host.
Pass `--device phone`, `--device tablet` or `--device mac` to narrow the run, `--out <dir>`
to save screenshots and `--dist <dir>` for a separate build. The optional checks use
`playwright-core`. If matching browsers are missing, install the ones you need with
`bun run playwright-core install chromium webkit`. These checks cover web layout and
interaction. Pass `--video-dir <dir>` for an additional WebCodecs check with the Mac
encoder's synthetic frames. See [the helper guide](../screen/AGENTS.md) for the command
to generate those files. Test the native shell, helper and permissions separately.

For Thread rendering, see the [T3 Code parity map](../docs/research/2026-12-14-t3-thread-parity.md)
and [comparison harness](scripts/thread-parity/README.md). Run its Weave examples in either
browser without a Host. A separate pinned T3 checkout adds paired captures, test evidence
and an offline review. Keep generated captures and review notes outside the repository.
For file, media, Find and Changes interactions, add the harness's
[`--destinations` runs](scripts/thread-parity/README.md#check-files-media-and-change-review).
The controller in those runs is synthetic. Use `src/host/local.host.test.ts` with
matching debug binaries to check identical paths on two real test Hosts.

The Bun patch for `@base-ui/react` names WebKit's focus guards for VoiceOver. Their button
role lets swiping reach the popup (see [Base UI #5237](https://github.com/mui/base-ui/issues/5237)).
Keep their focus handlers and the hidden state on other engines. On a Base UI upgrade,
check the Commands dialog in WebKit for unnamed buttons and backward and forward Tab
navigation. Retire the patch when the library supplies a name.

### The Mac

The Mac app is `src-tauri/` around the same page. `bun run mac:dev` starts Vite (`bun run dev`)
and opens the app on it, rebuilding the core when its Rust changes; the page reloads as you edit,
and the core closes the page's connections when it does. It reaches the installed Host on this
Mac (`~/.local/state/weave/daemon/daemon.sock`, or `$WEAVE_DAEMON_DIR`'s) and the Dispatcher the
computer is paired with: the person's own, so be careful what a dev build does there. Until the
computer is paired, it shows the pairing screen, which takes the link or URL and code from `weave
pair`, as `weave dispatcher connect` does. `bun run mac:test` needs `(cd .. && cargo build -p
weave-cli)` first, or its relay test skips. Its build goes beside the workspace's, never in it:
its own `src-tauri/target/` and `Cargo.lock`, the toolchain and `clippy.toml` from the repository
root.

`bun run mac:install` signs with the Apple Development identity of the iOS app's team, or ad hoc
(`WEAVE_SIGNING_IDENTITY` names another), and isn't notarized; the app doesn't update itself, so
install again after pulling. Keep `bundle.macOS.minimumSystemVersion` at 11.0: `tauri build` sets
`MACOSX_DEPLOYMENT_TARGET` from it, and on macOS 27.2 (2026-11-10) proc-macro libraries linked
for 12.0 or later come out corrupt (`mis-aligned LINKEDIT string pool`), so the build fails
finding `serde_derive` and the like. Cargo doesn't rebuild them when only that variable changes:
after a build with another target, `cargo clean --release --manifest-path src-tauri/Cargo.toml`.

Terminals are drawn in the page (WVE-205), here and on the iPad and iPhone: libghostty-vt in WebAssembly on a canvas,
from the holder's Ghostty pin, so it decodes the holder's snapshots. `bun run ghostty:web` builds
the module (`mac:dev` and `mac:install` run it first; its first run fetches Ghostty and the pinned
Zig, as the holder's build does), and a build of the page without it says a terminal has nothing
to draw with. Tests of the module and the stream skip without it. The page opens a WebSocket per
terminal at an address the core offers once (`terminal_stream`), and the core passes it through
to the Host's stream, on this Mac's `terminals.sock` or through the Dispatcher; the page never
reaches the Dispatcher's WebSocket itself. ⌘ keys are the app's. Option types the layout's
characters. ⌘-click opens a link. With a terminal focused on the Mac, ⌘⌥=, ⌘⌥− and ⌘⌥0
size terminal text independently of View zoom. `bun run mac:terminal-check` runs the
built app (`bun run tauri build --bundles app`) on a dev Host's terminal, with the debug `weave`
and holder built, and puts pictures of the canvas and its measurements in
`/Volumes/External/Build/weave-mac-terminal-check`. Its window comes to the front while it runs.
Use `bun run mac:terminal-check -- --isolated` to run in a disposable shell and a fresh output
directory. This checks in-place updates with generated output and skips the system clipboard.
The original check runs `top` or `htop` and replaces the system clipboard, restoring only its
text. Use that check only when those effects are intended.
The module and fonts are in every build of the page that has them, the iPad's too, about 10 MB.
A browser alone draws no terminals. The menu bar's Session, Tab, Block, Go and View menus are
the app's commands, which the page tells the core when it starts (`set_menu`), with their keys
(`src/app/commands.ts`): ⌘D and ⌘⇧D split, ⌘W closes the Block with the keyboard, ⌘T a new tab's first Block, ⌘⇧[
and ⌘⇧] the tabs, ⌘⌥ and an arrow the Block that way, ⌘⇧↩ zooms a Block, ⌘N a thread with the agent used last, ⌘⇧N a terminal, ⌘K
the palette. On the iPad and in a browser the page handles shortcuts and keeps ⌘=, ⌘− and ⌘0 for terminal text.

On Mac, View → Zoom In (⌘= or ⌘+), Zoom Out (⌘−) and Actual Size (⌘0) scale the main webview,
including dialogs and pairing (WVE-296). The menu handles these keys except +, which WebKit hears.
`src/mac/zoom.ts` keeps the step on the device. The title row leaves room for the fixed native
buttons at every scale. Window → Zoom still resizes the window. To verify the menu, keyboard,
relaunch and rendering, run the [Mac check](scripts/thread-parity/README.md#check-weave-on-mac).
Closing the window (its red button) hides it. Enabled alerts keep coming.
A click reopens the corresponding item or thread.
`weave://thread/<host>/<thread>` does the same and `weave://pair-dispatcher?…` offers a pairing,
once the app is installed. A `weave://search?q=…` URL opens a work search only. Keep outside
text out of command matching and drop the request during pairing or an existing dialog.
**Copy search link** in the palette’s filter menu copies the query, never the matching data.
**Pin search to Home** stores a chosen work query with this Dispatcher's other local pins.
Recompute its count from the same matches the palette shows. Leave search history and
command queries out of storage. Opening a pin is a search, never command execution.

The window has no title bar of its own (Tauri's overlay style, `src-tauri/src/lib.rs`): the page's
top rails are its title row, as Rex's are. The traffic lights sit over the leftmost of them, the
list's or, while it's hidden, the Session's, which leaves them `--traffic-lights-width`
(`src/styles.css`, with their place, `TRAFFIC_LIGHTS`, in `lib.rs`), and a rail's empty parts drag
the window and zoom it on a double click (`dragsWindow` in `src/app/platform.ts`, Tauri's
`data-tauri-drag-region`, with the `core:window:allow-start-dragging` permission). A terminal
check's window keeps its title bar.

### The iPad and iPhone

The same shell, built for iOS (ADR 0033, WVE-221): `bun run ios:build` runs `tauri ios build`
on `src-tauri/gen/apple`, a release build exported for development, signed by the team in
`tauri.conf.json` (`bundle.iOS.developmentTeam`), and `bun run ios:install -- --device <udid>`
puts it on a device. Xcode needs an account of that team signed in (Settings, Accounts) to make
a provisioning profile the first time. It needs `xcodegen` and the Rust targets
`aarch64-apple-ios` and `aarch64-apple-ios-sim`. The Xcode project is generated once and kept:
edit `gen/apple/project.yml` and the files beside it, not the `.xcodeproj` alone, and never run
Xcode's build on it without Tauri's (`tauri ios build` or `ios dev`), which its Rust step asks for
its options.

A device pairs with the Dispatcher on the pairing screen, from `weave pair`'s link or its URL and
code, and the core keeps the pairing and the Secure Enclave key in the app's own directory: it's
the device's alone, shared with nothing. There's no Host of the device's own or menu bar.
Request alerts are opt-in. The page lays out above a software keyboard (`src/app/use-soft-keyboard.ts`:
the web view keeps its size under one, so the page follows what's visible), and a terminal takes
touch itself (`src/terminal/web/view.ts`).

To try it by hand without the person's Dispatcher, `bun scripts/dev-stack.ts` runs a dev
Dispatcher and Host and prints a URL and code; a simulator reaches it at `ws://127.0.0.1`, which
`Info.ios.plist` allows for local networking only. A device has one pairing, so pairing it with a
dev Dispatcher takes it off the person's: use a simulator.

**New note** and **Recent** (WVE-302) work offline from Home and the pairing
screen. Keep device notes outside the pairing and Session lifecycle. The app
core in `src-tauri/src/notes/` journals Pages and immutable drawings in the
private Coppermind directory. SQLite is the recovery source. Done and Export
publish a complete local `.cpr` through `weave-coppermind`. Only a future
Dispatcher acknowledgement can advance a merge base. No note sync yet.

The Mac and iPhone edit text and captions and show PNGs. On iPad, Capture.swift
owns the continuous Page and PencilKit. Recent imports the original WVE-301
draft by its stable ID and leaves `coppermind-quick-note.plist` untouched.
Leave the device’s pairing alone. On a physical iPad, launch offline, start
with a stroke, type two paragraphs, split at the cursor, insert a drawing,
duplicate it and change one copy. Check palm rejection, growth, scrolling and
rotation. Lock and force-quit during saving and after the local save indicator.
Reopen from Recent and compare the last durable edits. Cancel an untouched
Page and confirm the list is unchanged. Share, unzip the resulting `.cpr` and
check `read.html`, `note.md` and the PNGs away from Weave.

## Conventions

- Tests run in Vitest with happy-dom and Testing Library; query by role and accessible name.
- Loading and running work use `Spinner`, an eight-bar waveform in the active theme. Give a
  standalone wave an accessible label, or use `aria-hidden` beside a label that already names
  the work. `<Button busy={…}>` shows it and disables repeated clicks. Reduce Motion leaves
  the bars still. Waiting and unread indicators keep their distinct dots.
- Typography and fonts follow shadcn `base-mira` with Rex's hierarchy as reference (WVE-267,
  `src/styles.css`): bundled `@fontsource-variable/geist` (`Geist Variable`) is `--font-sans` and
  `--font-heading` for the app shell and thread prose, while `"JetBrains Mono Nerd Font"` stays
  `--font-mono` (inline code, code blocks, diffs, Host-run terminal output) and Terminal Blocks.
  Use Tailwind's standard type scale (`text-xs` / `text-xs/relaxed` for chrome, secondary labels
  and tool rows, `text-sm` / `text-sm/relaxed` for titles, thread prose and the composer,
  `text-base`/`text-lg` for Markdown `##`/`#`, and `base-mira`'s `text-[0.625rem]` on micro badges
  and shortcuts); `src/type-scale.test.tsx` guards the font split and rejects off-scale arbitrary
  sizes.
- Agent text fetches nothing without consent. Markdown images become links that ask first, and the
  built app runs under a Content Security Policy (`src/content-security-policy.ts`, added to the
  page at build time only) that loads nothing from another address but the Dispatcher's
  WebSockets.
- Xcode builds use Xcode's configured DerivedData location. Never pass `-derivedDataPath` or
  `-resultBundlePath` under `/tmp` or the home directory; an isolated build goes under
  `/Volumes/External/Build/xcodebuild.noindex/<name>` and is removed afterwards.
- The bundle id is `com.veezee.weave`, the Mac's and the iPad's and iPhone's. Leave the Alpha installed on devices
  (`com.veezee.alpha`) and its Portal pairings alone; removing it is a deliberate step.
- Keep device acceptance separate from unit tests and simulator runs, and record devices and OS
  versions with it.
- Never commit signing assets, provisioning profiles, device keys or Xcode user data.
