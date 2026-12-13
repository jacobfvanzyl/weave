# Daily work in Weave across Mac, iPad and iPhone

12 December 2026 · WVE-276 · baseline `734823fc`

The useful test is whether a person can find something that needs a decision, inspect the
conversation and the running program together, act, and get back to the previous place.
A Project is the anchor for directories and related links. A Session is the place to keep
a thread, a terminal and a Mac window together. Home and search work across them.

This review used published source and documentation and read-only inspection of the installed
apps' resources. No private conversations, clipboard history, search history or credentials
were collected. Bundle resources establish which interactions exist in a build. They don't
measure latency or show that an interaction works in every account.

The [daily guide](../../app/docs/specs/wve-276-daily-work.md) describes the resulting commands,
limitations and recovery paths. [ADR 0040](../adr/0040-the-host-shares-a-window-or-a-dedicated-virtual-desktop.md)
records the display decision.

## Moving between tasks

**Superlogical Rex 1.0.1 (2338).** The installed App Intents metadata includes opening a
Session and invoking an action. [Rex's Mac actions](https://www.superlogical.com/rex/docs/reference/mac-actions)
connect navigation, activity and layout. A pending request can be hidden below a different
tab, a minimized Block or a Bot, so showing a count alone is insufficient. Weave can reveal
the exact Block from Home, search or Next Waiting Request. It leaves the decision to the
person. Back and Forward return to earlier work. An optional menu bar item shows the waiting
count and offers a few common commands without displaying conversation or window titles.

**Raycast 2.16.2.0.** The bundled list and detail templates and the
[Action Panel](https://manual.raycast.com/action-panel) demonstrate how to act on the
highlighted result without leaving the current task. In Weave, selecting a different row
changes the primary action. The second panel searches the highlighted row's actions.
Escape returns to the query. A context menu and touch buttons expose the same actions.
Commands that need a decision open their existing UI. The palette doesn't silently answer
a permission request.

Raycast's [command aliases](https://manual.raycast.com/command-aliases-and-hotkeys) shorten
frequent searches. Weave reserves four names in command mode. For example, `>wt` selects
New Worktree. This leaves Project and branch names alone in work searches. Exact command
titles rank ahead of group names, so `>new session` selects New Session when New Thread
is also available.

[Quicklinks](https://manual.raycast.com/quicklinks) are a good fit for a project's build
dashboard, runbook or issue board. Named HTTPS links belong to that Project on that device.
They support search, pinning and opening in the system browser. Weave doesn't ingest the
site or sync signed links through a Session. The [search field](https://manual.raycast.com/search-bar)
inspired filtering by kind and status, including combinations such as `is:waiting type:thread`.
**Copy search link** makes the same query available in another launcher without an
extension. A `weave://search` link can open a search for waiting Bots or pinned work.
For the same trip within Weave, pin the query to Home. The number follows the current
listings, including when work disappears, and the query remains available at zero.
Only an explicit pin keeps the query on the device.
It operates on the current pairing and never opens a result automatically. The palette
only searches work the app already knows about. Clipboard recording, general
disk indexing, shell extensions, global keyboard interception and sending unmatched queries
to an AI would each require a separate decision about access to unrelated personal data.

## Starting and following work

**T3 Code Nightly 0.1.17-nightly.20261212.6120.** The installed client includes steering,
queueing and choosing where work runs. The public [composer guide](https://github.com/pingdotgg/t3code/blob/main/docs/user/composer.md)
explains the distinction while a turn is running. Weave offers those actions per follow-up
when the agent supports them. A failed send leaves a newer draft alone and keeps a bounded
in-memory recovery copy, including files. Shared hardware shortcuts and touch alternatives
help the person keep the same workflow on smaller screens.

The [branch picker](https://github.com/pingdotgg/t3code/blob/b4a938febcf7780272e4440aaf0d4052e9687666/apps/web/src/components/BranchPicker.tsx)
and [thread launch service](https://github.com/pingdotgg/t3code/blob/b4a938febcf7780272e4440aaf0d4052e9687666/apps/server/src/orchestration-v2/ThreadLaunchService.ts#L795-L866)
separate choosing a base from creating a checkout. Weave uses that distinction in New Session.

- **Local** can reopen a checkout. A local branch with no checkout gets a separate one.
- **New worktree** shows the starting branch and the destination. The choice between a
  committed local branch, a cached remote branch and fetching from a configured remote
  is explicit. For a local branch the fetch target follows its configured upstream,
  including a differently named branch, then the same branch name on origin.
  Starting from the current default on origin follows a changed remote HEAD. A selected
  branch stays selected. T3 can fall back to another available base. Weave stops on a
  failed fresh fetch and lets the person retry or explicitly choose a cached base.
- The Host resolves the selected commit using its own Git environment. No prompt text is
  used to create a branch name. Uncommitted work remains in its original checkout.
  A listed local branch must still exist at launch. The Host checks the actual checkout
  after hooks run. A failed setup or launch leaves the checkout available for recovery.
  A first message belongs to the successfully opened thread.
- Weave keeps a Session tied to a directory on a Host. It doesn't automatically compose a
  multi-repository checkout or give an agent a new checkout on every follow-up.

**ChatGPT Desktop 26.1120.50957 (30866).** The installed web view includes thread find
and copy actions. [ChatGPT's search guide](https://help.openai.com/en/articles/10056348-finding-your-chats-projects-and-files-in-chatgpt)
describes finding previous work. Weave separates finding a destination from finding text
inside a thread or terminal. Thread find can open folded work. The outline jumps between
turns. Copy, quote, reuse, image paste and drop keep the person in the current conversation.
Changes groups file edits reported by the agent. Repository status remains a separate fact.

**Grok Bot 1.11.0.** Its installed renderer includes Routines and a run detail view. The
[product guide](https://grok.com/help/grok-bot) and [change log](https://grok.com/product/bot/changelog)
connect ongoing work with checking its outcome. Weave's Bot page exposes the schedule,
next occurrence in two time zones, recent outcomes, and a route back to the thread.
[ADR 0028](../adr/0028-bots-are-dispatcher-records-whose-work-goes-on-in-ordinary-threads.md)
originally left new schedules to the Bot so the person could create them in ordinary chat.
Its amendment retains that path and adds a direct form for reviewing an exact time and
cadence. Dispatcher ownership and agent permissions stay the same.

## Bringing the running Mac app into the Session

**Sill 0.5.1 (563) installed, 0.7.0 upstream.** These versions describe different workflows.
The [installed version's stage](https://github.com/Saffsanity/sill/blob/d669a813454603f76074491724ecb4339ad2185c/Sources/SillHost/VirtualStage.swift#L330-L350)
can park one selected window on another display. [Sill 0.7.0](https://github.com/Saffsanity/sill/releases/tag/v0.7.0)
adds a shared extra desktop and opening apps on it. The distinction matters when a program
opens a separate sheet, a popover or a second window.

The [November investigation](sill-window-streaming-and-a-screen-block.md) and WVE-236
checkpoint `b315b0f5` already tested a single-window path on a Mac. The spike's helper,
local surfaces, protocol and client are the starting point for WVE-276. The original four
adaptations from Sill retain provenance in [the helper notice](../../screen/NOTICE) and their
source headers. Earlier single-window timing data applies to that spike alone.

| Choice | What the person sees | What happens on the Mac |
| --- | --- | --- |
| Show a Mac Window | One chosen window | It may stay where it is or be moved to a display sized for it. |
| Open Virtual Desktop | An extra monitor shared by its viewers | A real display is created in the same login. Any content appearing there can be seen. |
| Bring a window here | An existing window on that desktop | Weave remembers its original placement and attempts to return it later. |
| Open an app | A private list and an explicit confirmation | Only one identifiable new main window is moved. Multiple windows require manual selection. |

The [virtual display implementation](https://github.com/Saffsanity/sill/blob/d17af0b82240f018cabec4a3536a43c0bec71d8b/Sources/SillHost/VirtualDisplay.swift#L146-L266),
[display lifetime](https://github.com/Saffsanity/sill/blob/d17af0b82240f018cabec4a3536a43c0bec71d8b/Sources/SillHost/VirtualDesktopLife.swift#L14-L49)
and [resize logic](https://github.com/Saffsanity/sill/blob/d17af0b82240f018cabec4a3536a43c0bec71d8b/Sources/SillHost/VirtualDesktopSize.swift#L384-L454)
are especially relevant. This macOS API is private and can change. Weave confines it to the
optional helper, verifies display identity and stops on loss. Physical desktop capture is
excluded. Zoom and pan are local to each viewer. Tile, cascade and moving a window affect
all viewers. The last viewer leaving triggers restoration and display teardown.

Opening an app is available only in the live Virtual Desktop. The person chooses a signed
local app from a short-lived list and explicitly confirms the Mac and app. A one-use ID
selects it. Paths, arguments and commands cannot be supplied by the viewer. macOS can
show prompts or windows on the original screen during launch. Disconnecting leaves the
new app running. Control requires a separate opt-in and a current picture. Keyboard input
targets a selected managed window. Agents gain no display or input tools.

The Mac can display shared local surfaces. Paired devices receive encoded video over the
existing Dispatcher connection. This keeps pairing and revocation in one place. A new app
alone cannot give an older Dispatcher the ability to relay screens. See the
[Host protocol](../specs/wve-85-host-protocol.md) and [Dispatcher protocol](../specs/wve-175-dispatcher.md).

## Search performance

The palette originally created a row for every match. A common broad search could
leave keyboard input waiting for hundreds of rows below the visible list. It now
renders the visible window plus a buffer, with the total and each result's position
available to assistive technology. Keyboard jumps scroll the target into view.

For a local stress check, a production build at 1320 × 840 contained 1,800 synthetic
threads. Each of nine repetitions changed a one-result query to `type:thread review`,
matching all 1,800. The median time from dispatching the input event to the next
animation frame fell from 99 ms to 17 ms in Chromium and from 211 ms to 17 ms in
WebKit. The initial render created 25 result rows. These measurements cover this
fixture on one Mac. They exclude Host traffic, physical input and display scanout.

## What the checks establish

- The app's [offline UI checks](../../app/scripts/ui-check.ts) exercise the built app with
  synthetic Projects, threads, Bots and generated desktop frames. They cover Chromium and
  WebKit at several sizes without access to a personal Host.
- The [worktree tests](../../app/src/host/worktrees.host.test.ts) and Host Git tests use
  disposable repositories. The [screen integration tests](../../host/tests/screens.rs)
  use a scripted helper and separate viewers. The Tauri tests cover the paired relay.
- The [native test guide](../../screen/AGENTS.md) separates synthetic hardware codec and
  surface tests from the optional real monitor check. A passing offscreen run cannot establish
  permission ownership, live window movement, display behavior after sleep, or end-to-end
  latency from a physical iPad. Those are separate acceptance checks.
