# Daily work in Weave

WVE-276 · Mac, iPad and iPhone

Use **Home** to see decisions, pins and recent work. A **Thread** keeps its conversation
even if it has no Session. A **Bot** names a Thread. A **Project** groups directories.
A **Session** keeps the tabs and Blocks for one directory on one Host. You can leave a
Session, check another and return while its Host keeps working.

## Find a task and act on it

Choose **Open next** under **Needs you** to go straight to a pending request. You can
open a Thread from either device without finding a particular tab or Block.
Check the details in the conversation before you answer. If another device already
answered, Weave tells you the request changed. Choose **View current Thread** to see
what is waiting now. Opening a row never grants permission.

On a Dispatcher and Host with the shared inbox, **Needs you** lists each permission and
question separately. Open one from Home or **⌘K**. Use **⌘⇧U** to move through the live
requests, including two in the same thread. A request outside a Block opens on its own.
Closing the question leaves the Session layout alone.

**Seen** means the card was visible on a focused device. It still needs an answer. An
**Offline** request stays listed until Weave can check with its Host. If another device
answered first, the row disappears and its old link says **No longer waiting**. An old
link never answers a request or follows a Bot into its next thread.

The inbox works with notifications turned off. While the Dispatcher is unavailable,
the Mac still shows work waiting on its own Host.

On a phone, choose **Home**, **Sessions** or **Threads** on the bottom rail. On a Mac or
iPad, open Home from the top of the sidebar. Pin a row with the pin at its right, or open
the result's actions. Pins stay on this device for this Dispatcher. An urgent pinned item
appears under Needs you until it no longer needs a decision.

Choose a category under the search field or press **⌘K**. Type words in any order.

| To find | Try |
| --- | --- |
| An approval or question | `type:thread is:waiting reconnect` |
| A named Thread | `type:bot Scout` |
| A running job or live Terminal | `type:process is:running` or `type:terminal build` |
| A Project, even with every Host offline | `type:project weave` |
| A Session by path or branch | `type:session fix-reconnect` |
| A Coppermind Page by title | `type:note checklist` |

**Processes** includes jobs whose Thread closed. Opening a Terminal shows its output.
Input control changes only when you take over. Choosing a Project opens New Session
when a location is connected, or Connections when none are.

**Notes** searches titles on this device. A Page with no title appears as **Untitled
note**. Choose **Recent** beside **New note** to see text excerpts and ink previews.
Before pairing, use **Find a note** or **⌘K** on the pairing screen. The title search
and editor both work offline. Changes and pins stay on the device.

Type `>` for commands. Start with `>ns` for New Session, `>wt` for New Worktree, `>vd` for
Open Virtual Desktop or `>wait` for the next waiting request. Press Return to run the
selected command. The list shows available commands only. Short names work inside
Search and are listed under **Settings → Shortcuts**.

| Filter | Values |
| --- | --- |
| `is:` | `waiting`, `running`, `unread`, `pinned` |
| `type:` | `session`, `thread`, `bot`, `process`, `terminal`, `app`, `screen`, `project`, `host`, `link`, `note` |

Return runs the action named for the selected row. **⌘Return**, a right-click or the row's
actions button opens a second search for actions on *that result*. Escape goes back to the
original query. The palette indexes work summaries and saved layouts. To search the text
inside a thread or terminal, focus its Block and use **⌘F**.

On a Mac, **Show Weave in the menu bar** in Settings adds a shortcut to Search Weave,
Next Waiting Request, Home, New Session and New Worktree. The status item shows the number
waiting. It leaves titles, message text and window names out of the menu.

### Turn a Thread into a Bot

On a Dispatcher that supports naming existing Threads, open your personal
Thread and choose **Thread actions → Turn into Bot**. Check the conversation
title and choose a permanent name, such as `Scout`. Use up to 48 letters,
digits, underscores or hyphens. Start with a letter and avoid the reserved
`wt-` prefix. Names are unique even when capitalized differently.

Add standing instructions if you want them to apply to future turns. Keep
credentials out of this field. Choose **Turn into Bot** to confirm. The
current turn keeps its original instructions. A queued follow-up will
use the new ones. Any pending approval still applies to the original
proposal, including its Working Tree and Computer.

Open **⌘K** and search for `type:bot Scout` on either device to find the
same conversation. Naming leaves your draft, home Session and resource
choices alone. It starts no work. Use **Thread schedules** to add a
schedule separately.

### Keep a search on Home

In **⌘K**, try `type:bot is:waiting` or `type:terminal build`. Choose **Filter results →
Pin search to Home**. The number beside the search follows the latest work listings.
Choose it to see the matches, even if there were none when you pinned it. This works
for words and filters. It never runs a command.

Only searches you pin are kept. Their text is visible on Home and saved on this device
for this Dispatcher. Avoid saving sensitive terms. Use the unpin button beside the count
or choose **Unpin search from Home** in the same filter menu.

### Reopen a search from Raycast or Shortcuts

For ready-made searches, download [Weave Quicklinks](../weave-quicklinks.json) and choose
[Import Quicklinks](https://manual.raycast.com/quicklinks#import-quicklinks) in Raycast.
The file includes Search Weave, Needs You, Running, Unread, Pinned, Bots, Terminals,
App Windows, Screens and Project Links. It contains no Project names or pairing details.

For a custom search, enter it in **⌘K**, open **Filter results**, then choose **Copy search link**.
Save the link as a Quicklink in Raycast or as an open-URL action in Shortcuts. For instance,
`weave://search?q=type%3Abot+is%3Awaiting` shows Bots awaiting a decision.
`weave://search` opens the palette ready for typing.

A link includes your search text and filters. Keep sensitive words out of a link you share.
Weave searches the current pairing, so the results can change as work progresses. Opening
a search never runs a command or opens a match. If another dialog is in progress, Weave
leaves it alone and discards the request. Close the dialog and open the link again.

### Connect a Project to other tools

Use a Project's actions to manage its links. Give the link a name and an HTTPS address,
such as the team's issue board or a build dashboard. Search for the name or `type:link`
and pin frequently used links. Opening a link hands it to the system browser. Weave
doesn't fetch the page, index browser history or need an account for that service.

Links are saved on this device under the Dispatcher and Project. Use an ordinary page URL.
Addresses with embedded sign-in details and common token parameters are rejected. Signed
addresses and private invitation links can contain secrets in other forms too.

## Start a Session or a worktree

Pick the Project and Host in **New Session**. In a Git repository there are two choices.

- **Local** opens an existing checkout. In **Worktree**, search folder and branch names
  together. Choosing a local branch with no checkout creates a separate worktree for that
  branch when you start. If the branch disappears, Weave asks you to choose again.
  Use **Check out a branch…** to enter a name Git may create if it is missing.
  Your original directory stays on its current branch.
- **New worktree** creates a branch in a separate checkout. **⌘⌥N** goes straight here.
  **Start from** shows the base. Choose a local branch to use its committed state.
  Turn on fetch to start from its upstream or the same name on origin. Weave shows
  which branch it will fetch, including when a branch such as `dev` tracks `team/trunk`.
  Choose **Origin default** to follow origin’s current default even if it has changed.
  A remote branch with fetch off uses the cached commit, which works offline.
  Uncommitted edits in another worktree stay there.

An older Host can show existing checkouts and accept a Git ref or commit ID. If it can’t
verify the default branch locally, Weave offers the primary checkout’s branch or HEAD.
Update Weave on that Host for full branch search and fresh fetches from configured remotes.

Use the suggested name or enter your own. The preview shows the folder name. The generated
branch name doesn't use your prompt. In Settings → Worktrees you can choose whether to
start on the New worktree tab and whether to fetch by default.

Start a terminal or choose an agent. **Add a first message** makes one **Start and send**
action. Browsing and cancelling the picker make no checkout. If a fetch fails, you can
retry or choose a different base. A checkout left by a successful Git operation and a
failed launch can be reused. Weave rechecks the checkout shown on the form before starting,
including on a retry. If the path was replaced or the branch changed, select the checkout
again. A failed first send goes back to the thread for review. Weave never repeats a
prompt automatically.

## Work in a Session

Use the **+** next to the tab pills, a split action or **⌘O** to choose a Block. A Session
remembers its layout on the Host. Every Block keeps its own header. On a Mac or iPad,
the controls at the right split, float, zoom or close that Block. Use **More** for any
controls that don’t fit. A floating Block offers **Dock** and **Minimize**.

A thread’s **Changes**, **Thread outline** and **Find** apply to that conversation, even
when you were typing in a different Block. Use **More** to pin the thread to Home, copy
its link, check its status or focus its composer. **Find** in a terminal searches that
terminal’s screen and scrollback.

A phone presents one Block at a time. Tap another name in the Block header or use search
to reveal it directly. With a hardware keyboard, a jump to a thread moves typing to its
composer. You can leave an unsent draft in another Block.

When the agent update notice appears, **Update to** installs the new version on
the Host and moves this thread to it. **Move to** uses a version already installed.
Both work before the first prompt. The same Block keeps your draft and attachments
on this device. If the new agent fails to start, you can still use the original
agent in that thread. For a thread with messages, moving waits for the current turn
and ends its background commands and running subagents.

| Action | Hardware keyboard |
| --- | --- |
| Home, next waiting request | ⌘⇧H, ⌘⇧U |
| Previous or next place | ⌘[, ⌘] |
| Toggle sidebar | ⌘B |
| New thread, new terminal | ⌘N, ⌘⇧N |
| New tab, previous or next tab | ⌘T, ⌘⇧[, ⌘⇧] |
| Split right or down | ⌘D, ⌘⇧D |
| Focus another Block | ⌘⌥ and an arrow |
| Zoom the current Block or return to the split | ⌘⇧Return |
| Focus the composer | ⌘L |
| Find in the focused thread or terminal | ⌘F |
| Thread outline | ⌘⇧O |
| Settings and shortcuts | ⌘, |

### Messages and changes

- **Return** sends, **Shift-Return** starts a new line. While a turn is running, **Steer**
  sends a correction into that turn when supported. **Queue** or **⌘Return** saves the
  message for after the turn. When only queueing is available the main action says Queue.
- During a reconnect you can keep typing. **Draft only** means this device is waiting for
  the thread, even if another client already has it open. When sending becomes available,
  press Return to send. An offline draft never sends by itself.
- Type `@` to look up paths when the Host supports it. Attach a text file or image with
  the picker, or drop files onto the composer. Paste an image directly when the agent
  accepts images. Check the attachment chips before sending.
- Copy a message, quote it in a reply, or reuse an earlier prompt. The existing draft and
  its attachments stay in place. Agent-supplied web links ask before opening. Check the
  host and full address first. Declining a request opens nothing.
- Find can reveal a match inside collapsed work. Use the previous and next controls to
  move between matches. Use the thread outline to jump between turns, or **Changes** to
  review file edits reported in that thread. This view covers the edits the agent
  reported and can differ from the repository's current Git diff.
- When reading older messages, choose **Latest** to return to the end. **Previous** and
  **Next** jump between waiting requests. Neither action submits an answer.
- Text drafts are local to this device. Attachment data stays in memory. If you edit the
  next message while a send fails, Weave keeps the newer draft and offers recovery. The
  recovery list holds up to four recent failures for at most fifteen minutes, subject to
  a total size limit. Changing or forgetting the Dispatcher clears the temporary data.

### Bots

Open a Bot's details to see **Schedules and wake-ups**. Create a one-time schedule or
choose a daily, weekday, weekly, monthly or yearly recurrence. Check the preview in the
schedule's time zone and your local time. Use the schedule's history to inspect recent
runs and open a run's thread. You can pause, resume, run now or remove a schedule where
offered. Removing a schedule deletes its run history. An active turn can still finish.

A draft for a Bot awaiting its first thread follows that thread even if a schedule starts
it on another device. If the Bot has moved on, check the earlier thread for **Unsent on
this device**. Copy the text and choose where to send it. The reader lists attachment
names without resending files.

## Keep a window beside your work

Choose **New Block → App window…**, press **⌘⇧A** or search for `>app`. Select
**Keep here** beside a window. It moves to its own display on the Session's Mac.
A second window from the same app can live in a different Session. Adding or removing
a display may change other window positions on the Mac.

- Use **⌘K** and search for the app, window title or `type:app`. You can pin the
  result to Home. The window picker offers **Go to** for windows already assigned.
  Either route takes you to the owning Session, tab and Block. Tabs show the
  window title before the app name so two documents are easier to tell apart.
- Windows under **In use** need one more step. Return the window from Virtual
  Desktop or disconnect its Screen viewers, then choose **Refresh windows**.
  You can keep another window from the same app in the meantime.
- Switch to a thread or another Session and come back. The Mac keeps the window
  tucked away, even if every viewer disconnects. On another device choose
  **Open window**. Use **Control** to interact, and Escape to stop.
- **Disconnect** stops viewing here. Use **Return window to Mac** in the Block
  menu or close the Block to release it for everyone. The application stays open.
  To move it to another Session, release it first, then choose **Keep here** in
  that Session. If the Mac is still returning it, choose **Refresh windows** once
  the window is back.
  **Replace app window…** releases the previous window when you save the new choice.
- A Mac lock, lost permission, closed window or Host restart can break the assignment.
  Use **Choose a window…** to reconnect. If the same window is still available,
  the picker offers **Reconnect** in its existing Block. Weave won't guess from a
  document title. If the app refuses to restore its old position, check it on the Mac.

To view a window where it is, choose **View window in place…**. For several windows,
menus or separate dialog windows in one picture, use the Virtual Desktop.

## Bring Mac windows to the Virtual Desktop

A Mac Host with the optional `weave-screen` helper can show a single window or provide
one **Virtual Desktop** shared by its viewers. A Virtual Desktop is an extra monitor in
the Mac's current login. **Anything macOS places on it may be visible to viewers.** It is
not a separate login. Adding or removing a display can change window positions.

1. Choose **Open Virtual Desktop** from the Block menu or search. A saved Screen Block
   waits for you to open it on this device. To see just one window, use **Show a Mac
   Window** and choose it. A failed desktop never falls back to a physical display.
2. Choose **Bring a window here**, then search the Mac's windows. Bringing a window
   moves that actual window. With multiple windows, use **Manage windows** to tile,
   cascade, return one window or restore all. Viewers share the same arrangement.
3. To start something new, choose **Bring a window here → Open an app…**. Search by name
   or bundle ID. Confirm the app and Mac with **Open app**. Weave lists eligible signed
   apps that aren't already running, only when the Mac supports this and has the necessary
   permissions. The list is private to this viewer and expires in one minute. A new window
   can briefly appear on the Mac first. If several appear, pick the window yourself. When
   a reply is lost, check the windows before trying again. Weave never retries a launch.
4. In view-only mode, pinch or use **Zoom view** for up to 4× magnification. Drag to
   pan, or focus the enlarged view and use the arrow keys. Double-click to enlarge the
   area under the pointer. Double-click again or choose **Fit to Block** to reset. Zoom
   changes this viewer alone. It leaves the actual Mac display size unchanged.
5. Choose **Control** if you want to interact. The view keeps its magnification. A tap
   clicks, dragging moves things on the Mac and two fingers scroll. Double- or triple-tap
   to select text where the app supports it. Stop controlling to pan again. Select a managed
   window in the live picture before typing on the desktop. On a phone use **Type text**,
   then **Type**. With the field empty, use Tab, the arrows, Backspace, Return or Esc on
   the same strip to send a single key to the Mac. A physical Escape key releases control
   in Weave, as do losing focus and disconnecting. Reconnecting or changing the picture
   path requires fresh input consent.
6. Zooming, floating or docking a visible Block keeps its viewer connected. Hiding it
   stops that stream. **Disconnect** also turns off automatic viewing for that Block on
   this device until you open it again. The last viewer leaving releases the display and
   the helper attempts to restore the windows it moved. Closing a view does not quit an app.

### Setup and recovery on the Mac

The helper needs macOS 14 or later. A local installation is available from the repository
root with `scripts/update-hosts --here-only --screens`. This installs the CLI, holder and
helper and restarts the local Host. Use the same Apple signing identity for later builds
so macOS can recognize the helper.

- In **Connections**, choose **Check access** for the Mac. This reads Screen Recording
  and Accessibility status without asking macOS for permission, listing windows or opening
  a stream. After changing access on the Mac, choose **Check again**.
- `weave screens permissions` checks access without prompting. Run
  `weave screens permissions --request` locally only when you want macOS to ask for
  access. Viewing needs Screen Recording. Moving or controlling windows also needs
  Accessibility. Installing the helper and listing the Host's features never ask.
- A paired device needs a Dispatcher advertising `carry_screens` and a Host that
  advertises screen support. If the Dispatcher is too old, **Connections**, **New Block**
  and saved Screen Blocks name the computer to update. Permission checks still work, as
  does the Mac’s own viewer. Remote viewers use encoded video.
- Unlock the Mac before reconnecting. If macOS cannot create a dedicated display, the
  app keeps the error visible and leaves the physical displays alone. A single-window
  view is a separate choice. This release gives agents no screen or input tools.

See [ADR 0040](../../../docs/adr/0040-the-host-shares-a-window-or-a-dedicated-virtual-desktop.md)
for the display boundary, [ADR 0042](../../../docs/adr/0042-an-app-block-keeps-one-window-for-its-session.md)
for App Blocks and [the helper guide](../../../screen/AGENTS.md) for offscreen
tests and the optional disposable-display check.
