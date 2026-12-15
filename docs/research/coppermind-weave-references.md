# Referencing work in Weave from a Coppermind note

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295/plan-file-based-notes-apple-pencil-canvases-and-notebooks-in-weave) · Design exploration · 15 December 2026 · [Notes in Weave](file-based-notes-in-weave.md)

## Working inside the note

**A Thread or terminal cell gives me the full interactive Block inline, from the first release that supports it. An answer reference follows the latest completed answer until I freeze it.** These choices apply on Page and Canvas. The note holds references to the work. The Host continues to run it.

Take [Three prints](file-based-notes-in-weave.md#one-note-over-a-week) one step further. I open the note in my Studio Session on the Mac.

1. In a blank cell I choose **New Thread**, select an agent and send my sketch and the three frame widths. I can read, prompt, steer, queue, interrupt and answer requests in the cell. The agent gets only what I send it.
2. I choose **Reference answer** below my sketch. The agent finishes with “Leave 39 cm at either end.” Weave saves that answer in the file automatically.
3. I add a **New terminal** cell and check the measurement file in the same worktree. It says 186 cm. I can type, select, paste, search and scroll in the terminal. Its output stays out of the note unless I explicitly copy a selection.
4. I send the correction in the Thread. The answer reference keeps 39 cm while the agent works. When the next answer completes it changes to 42 cm and saves again. My earlier calculation keeps its own inputs and saved result. Nothing reruns.
5. I choose **Freeze answer**. That cell keeps the exact answer I see, even if a later turn finishes before my change reaches the Dispatcher. It still leads back to its turn. **Make independent copy** gives me editable text.

For a decision based on the first answer, freeze it before sending the correction. For a decision based on an older message, offer **Freeze this answer** on that message. The [sample packages](file-based-notes-in-weave.md#inspect-a-real-example) cover note-to-note reuse. They have no live connection to a Host.

## Where new work starts

| Where I open the same note | Use existing work | Start from a blank cell |
| --- | --- | --- |
| Notes, outside a Session | Insert a reference and work in an existing Thread or terminal inline | Offer **Open in Session**. No new agent or shell here. |
| Session A | The same references still resolve to their original sources | **New Thread** and **New terminal** use A's Host and directory. |
| Session B, even on another Host | Work started in A still points to A | New work starts in B. Show its Host and directory before launch. |
| Offline | Read saved answers and edit the note. Keep unsent prompt drafts local. | Wait for a connected Session. Never queue a shell launch, keystrokes or a prompt for automatic replay. |

The context of this open view supplies the Session. Saving, syncing or copying the note never makes that Session a property of the file. A plain link remains available when I only want navigation.

Use **Insert → From Weave**, paste a recognised link, or drag from another Block. Offer the full Block when the source is a Thread or terminal. From an answer, offer the live answer reference first. Reuse [the work index](../../app/src/session/work-index.ts) for suggestions. A closed Thread or disconnected Project can be missing from search. Resolve saved targets independently.

**Proposed ownership.** Create work through the Session's existing launch flow and record membership there, even if the inline cell is the only place showing it. Offer it under **From this directory**. Keep the note's own Block opaque to the [Session's membership and close handlers](../../app/src/components/session/session-view.tsx). A reference never adopts existing work into another Session. Removing a cell, undoing its insertion or closing Notes removes a view. Explicitly ending work or ending its owning Session follows the ordinary lifecycle. If closing the last Block would end that Session, identify the running work and offer to keep the Session. Reopening a reference cannot recreate an ended terminal.

For a failed launch, separate “did the Host create it?” from “did the note save its ID?”. Keep a recoverable local record. Reconcile with the Session before offering another launch. Never guess by matching names. Respect existing restrictions, including the Bot Session's single Thread.

## The same controls in two places

Reuse the [app's Thread and terminal bodies](../../app/src/components/session/blocks.tsx) with the source Host's controls. Today's terminal body looks up a terminal in the current Session. A reference needs to bind it to the source Host independently. Share the active connection and drafts across placements on a device. Keep scroll position, size and keyboard focus local to each view.

- **Input.** Tap the composer or terminal and type directly. No activation step. The cell handle moves or resizes the cell. A gesture begun on paper stays with the note even if it crosses a Block. Pencil strokes begun in an ink cell stay there. Use the margin to scroll Page, and a two-finger gesture to pan Canvas. A visible focus control returns to the note. Escape inside a terminal goes to the program.
- **Threads.** Only the focused input sends. Mark an [inbox request](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md) seen only when its actual card is visible in a focused window. Revalidate the exact pending ID before answering. A response on the Mac resolves that same request on iPad.
- **Terminals.** Attach to the existing [Host stream](../../protocol/src/terminals.rs) using a fresh ticket. The [Host sizes the first stream, then follows the last one to type](../../host/src/terminals/mod.rs). Let that placement set the device's proposed size while other placements clip or scroll. Canvas zoom alone must never resize the shell.
- **Navigation.** Reuse the active view when switching Page and Canvas. Drop hidden subscriptions when no longer needed. Opening a note can reconnect to existing work. A closed Thread shows saved history where available and an explicit action to reopen that same Thread. A missing owner leaves the view unavailable.

## Which sources can work today?

The underlying reads below exist in Weave. The cell UI, cross-links and storage are proposals.

| Source | Useful view | Identity and limits |
| --- | --- | --- |
| Project | Name, locations and **Notes mentioning this Project** | Use the [Dispatcher Project ID](../../protocol/src/dispatcher.rs). Refresh with `projects/get` by ID and verify the returned ID. Show when checked. [Project watches are still pending](../specs/wve-175-dispatcher.md). A new Session is a separate action. |
| Thread or answer | Full interactive Thread, latest completed answer or frozen answer | Resolve the [Thread authority](../specs/wve-175-dispatcher.md#thread-authority). Keep the original Host ID for legacy Threads. A turn belongs to its Thread. |
| Bot | Activity and the current Thread | Follow the Bot ID via `bots/watch`. Label a change of Thread. A citation from yesterday stays on yesterday's Thread. A disconnected Host can make the Bot look idle. Show connectivity separately. |
| Inbox request | Whether a particular question still needs me | Use the [inbox item](../../app/src/session/inbox.ts). Open the actual request and recheck it there. A glance at the note must leave [seen state and alerts](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md) alone. |
| Terminal | Full interactive terminal, or copy selected lines as text | Use the source Host and [terminal ID](../../protocol/src/terminals.rs). A later screen has no stable address for the same lines. |
| Session or worktree | Jump back to the working context | The [Session](../../protocol/src/sessions.rs) uses a directory on one Host. A path can be reused. Check the recorded creation time, confirm ambiguous matches and never recreate a missing Session on open. |
| File, generated diagram or report | Keep the chosen bytes and link to their origin | Start with a selected attachment or excerpt. [The file API](../../protocol/src/files.rs) lists names and kinds. Following a working file needs a scoped read from the chosen Host, a location and a way to detect changes. For a fixed Git version keep repository, commit and path. A new output needs an explicit identity before it can replace an older one. |

**Start from either end.** From a Project or Thread, choose **Mentioned in notes** to see the relevant sentence or ink thumbnail. Tap through to the exact cell. Build this list from the library's explicit references and local edits. The app can show the list beside work on a Host without giving that Host the library. One note can mention several Projects. Removing a Project leaves the note intact.

**A different kind of live cell.** Imagine “Threads waiting on me in this Project”. That follows a changing set. Store the filter, compute [Project membership](../../protocol/src/projects.rs) in the app and show partial results if a Host is away. A result creates no permanent backlink unless I keep it. Try this after individual references work.

## What travels with the file?

The person's Dispatcher stores and indexes the library. Hosts get only what I send. The full Block is a way to interact with a source. An answer reference is the way to bring its latest completed answer into the file automatically. Keep full transcripts, terminal scrollback, connection tickets, unsent prompts and pending controls out of `.cpr`.

Three illustrative entries under `cells` in `document.json`. Page order and Canvas placements refer to these local keys. The names and IDs are examples.

```json
{
  "discussion": {
    "type": "weaveReference",
    "target": {"kind": "thread", "dispatcherId": "studio-dispatcher", "threadId": "wt-h0J2Q0eBFkK1wBrrEWZpEg"},
    "show": "block",
    "label": "Check the print spacing"
  },
  "shell": {
    "type": "weaveReference",
    "target": {"kind": "terminal", "dispatcherId": "studio-dispatcher", "hostId": "studio-mac", "terminalId": "shell-2"},
    "show": "block",
    "label": "Studio terminal"
  },
  "check-spacing": {
    "type": "weaveReference",
    "target": {
      "kind": "thread",
      "dispatcherId": "studio-dispatcher",
      "threadId": "wt-h0J2Q0eBFkK1wBrrEWZpEg"
    },
    "show": "latestAnswer",
    "label": "Check the print spacing",
    "snapshot": {
      "turnId": "turn-7",
      "capturedAt": "2026-12-15T08:30:00+02:00",
      "text": "With the new wall width of 186 cm, leave 42 cm at either end."
    }
  }
}
```

**Freeze** keeps the cell ID and placements, puts the displayed `turnId` in the target, sets `show` to `frozenAnswer` and keeps the displayed text. Every placement of that cell freezes together. To keep following alongside it, add a second answer reference. An independent copy gets a new ID. For a turn with no stable ID, offer to save the text with a link to the Thread and explain that the exact turn cannot be reopened.

**Offline and export.** Show the saved answer, attribution and date. A Block has a label and connection state. A copied terminal selection is ordinary note content. Reading copies contain inert content and omit private routing details. An imported file shows previews until its sources have been verified and confirmed for this library. A prompt or kernel gets only the reviewed selection, even if it includes another Thread's answer.

## Saving answers while the note is closed

The following is a design to test. Weave has the Thread and terminal APIs. It has no Coppermind sync service yet.

1. **Register the reference.** Derive a reverse index of live answer cells from the current library revisions. For each distinct Thread, [resolve its owner](../../dispatcher/src/authority.rs) and verify the returned IDs and version. The same Thread can supply many cells. Send the Host only the Thread lookup. Keep note IDs, surrounding text and backlinks in the library.
2. **Find the last completed answer.** The Dispatcher already [follows turns](../../dispatcher/src/follows.rs) using watches and [`threads/get`](../../protocol/src/threads.rs). A listing preview may be partial. Use the final message of an `ended` turn with content. Keep the previous answer during a later turn, failure, interruption or cancellation. A first answer still pending has a clear empty state. Show failure separately.
3. **Close the gap after a disconnect.** Today's read gives the latest turn or one named by ID. It can miss a successful answer followed immediately by a running or failed turn. Propose a narrow Host read for the latest completed answer with its turn ID and journal position. Recheck on reconnect and journal reset. Never infer order from opaque IDs or timestamps. Never wake an agent for this read.
4. **Commit once per note.** A new completed answer creates a library revision, even with every device asleep. Refresh all matching live cells, reading copies, digests and the search entry together. Suppress duplicate delivery. Keep automated updates separate from the person's edit time and undo history. A device offline gets the last revision it downloaded. It catches up on reconnect.
5. **Protect edits.** Apply only to the same still-following cell and target. Recheck the latest revision before publishing. A freeze, deletion or retarget wins against an in-flight refresh. An offline freeze carries the exact answer the person saw. Preserve unrelated edits, including unsent ink. Never write a derived preview back into a source note or feed output into a new turn.

## What to prove first

After capture and note-to-note links, test a full Thread and terminal on a physical iPad with the same work visible on the Mac. Start both inside a Session, reopen in Notes and in another Session, move the cells, switch views mid-draft, answer a request once and type into just one terminal. Check that removing a reference sends no close or duplicate input. Test a failed launch acknowledgement and loss of the original Session.

Close the note, finish one answer and start a failing turn. Reconnect the phone and open the downloaded file offline. Verify the completed answer and the absence of history and scrollback. Place a second answer reference and an independent copy beside the first. Race another completion with a freeze on the iPad. Check the frozen text, live answer, independent copy, export, search results and revision count. Repeat after journal pruning and a conflicting ownership claim. No case may create a replacement process.

**In-memory check, 15 December.** Starting with two references showing 39 cm, apply the 42 cm answer before or after freezing one reference at 39 cm. Both orders left the same frozen answer, the other reference at 42 cm and an unrelated ink draft unchanged. A subsequent failed turn left the answer in place. This checked the example data only. The Host read, package writes and two-device trial remain to be built.
