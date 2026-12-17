# Referencing work in Weave from a Coppermind note

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295) · [WVE-299](https://linear.app/jacobfvanzyl/issue/WVE-299) · Design exploration · 15 December 2026 · Revised 17 December 2026 · [Notes in Weave](file-based-notes-in-weave.md)

This proposal uses [native Threads](../adr/0047-native-thread-protocol.md), [Computers](../adr/0048-computers-and-execution.md) and [AG-UI](../adr/0049-ag-ui.md). The installed editor currently supports text and ink. See the [consolidation review](2026-12-17-client-consolidation.md#coppermind) for storage and access boundaries.

## Working inside the note

**A Thread or Terminal cell gives me the full interactive Block inline. An answer reference follows the latest completed answer until I freeze it.** Page and Canvas hold references to the same source. Pi Durable owns the conversation. Each running program has a Process ID.

Take [Three prints](file-based-notes-in-weave.md#one-note-over-a-week) one step further. I open the note in my Studio Session on the Mac.

1. In a blank cell I choose **New Thread**, review its Template and resources, then send my sketch and the three frame widths. I can read, prompt, steer, queue, interrupt and answer requests in the cell. Pi gets only what I send it.
2. I choose **Reference answer** below my sketch. The agent finishes with “Leave 39 cm at either end.” Weave saves that answer in the file automatically.
3. I add a **New Terminal** cell, review the chosen Computer and check the measurement file in the same Working Tree. It says 186 cm. I can type, select, paste, search and scroll. Its output stays out of the note unless I explicitly copy a selection.
4. I send the correction in the Thread. The answer reference keeps 39 cm while the agent works. When the next answer completes it changes to 42 cm and saves again. My earlier calculation keeps its own inputs and saved result. Nothing reruns.
5. I choose **Freeze answer**. That cell keeps the exact answer I see, even if a later turn finishes before my change reaches the Dispatcher. It still leads back to its turn. **Make independent copy** gives me editable text.

For a decision based on the first answer, freeze it before sending the correction. For a decision based on an older message, offer **Freeze this answer** on that message. The [sample packages](file-based-notes-in-weave.md#inspect-a-real-example) cover note-to-note reuse. They have no live connection to a Host.

## Where new work starts

| Where I open the same note | Use existing work | Start from a blank cell |
| --- | --- | --- |
| Notes, outside a Session | Open a linked Thread or Process by ID | Start a Thread directly. For a Terminal, choose a Working Tree, Environment and Computer and review placement. |
| Session A | Existing references keep their original IDs | Offer A as an optional home for a new Thread. Show which defaults are actually available. |
| Session B on a different Host | The same IDs still resolve | Choose resources explicitly or use authorized defaults. Opening a view leaves the target alone. |
| Offline | Read saved answers and edit the note. Keep unsent prompt drafts local. | Wait for the authority. Never replay a launch, keystroke or prompt automatically. |

A Session can supply defaults. The note never takes ownership of the Session or its resources. Files-only access needs no lease. Choosing a Computer leaves it idle until execution is approved. Moving the home or changing resources preserves pending operations on their original approved targets.

Use **Insert → From Weave**, paste a recognised link, or drag from another Block. Offer a full Block for a Thread or Process and a live reference for an answer. Combine the native directory and Process list with the [Session index](../../app/src/session/work-index.ts). Resolve saved targets independently of discovery and check access each time.

**Proposed ownership.** Save the Dispatcher and source identity in the cell. Closing Notes, removing the cell or ending a Session removes a view. Only an explicit Close Thread seals that Thread. Fresh commands follow their turn. An independent background Process or persistent Terminal has its own Stop control, budget and lifetime. Reopening a reference cannot recreate ended work.

For a failed launch, separate creation of the source from saving its ID. Keep the idempotency key and pending association in the local recovery store. Recover the Thread creation receipt or the original Process plan and approval before offering another launch. Never guess by matching names.

## The same controls in two places

Reuse the [Thread conversation](../../app/src/components/native-thread.tsx) and [Process view](../../app/src/components/processes/pane.tsx). Conversation turns can use AG-UI. Management, placement and Terminal control use the native API. Share drafts across views on one device. Keep scroll position, size and focus local to each view.

- **Input.** Tap the composer or terminal and type directly. No activation step. The cell handle moves or resizes the cell. A gesture begun on paper stays with the note even if it crosses a Block. Pencil strokes begun in an ink cell stay there. Use the margin to scroll Page, and a two-finger gesture to pan Canvas. A visible focus control returns to the note. Escape inside a terminal goes to the program.
- **Threads.** Only the focused input sends. A pending decision belongs to the exact Thread generation, turn and request. Recheck them before answering. Answering on the Mac resolves the same card on iPad. A glance at a note leaves unrelated Inbox items untouched.
- **Terminals.** Restore the screen and output cursor passively. A person’s first input claims control at the current epoch. Hand back to Pi explicitly. If another view takes over, discard unacknowledged input and recheck the controller. Only an active controller may resize. Canvas zoom never resizes the shell.
- **Navigation.** Reuse the current view when switching between Page and Canvas. Drop hidden subscriptions. A closed Thread shows readable history. A missing or replaced authority leaves a saved snapshot and an unavailable link. Opening or syncing a note never creates work.

## Which sources can work today?

The underlying reads below exist in Weave. The cell UI, cross-links and storage are proposals.

| Source | Useful view | Identity and limits |
| --- | --- | --- |
| Project | Name, locations and **Notes mentioning this Project** | Use the [Dispatcher Project ID](../../protocol/src/dispatcher.rs). Refresh with `projects/get` by ID and verify the returned ID. Show when checked. [Project watches are still pending](../specs/wve-175-dispatcher.md). A new Session is a separate action. |
| Thread or answer | Full interactive Thread, live answer or frozen answer | Resolve the [native Thread](../specs/wve-309-thread-v2.md) by Dispatcher, Thread ID and generation. Identify completed answers by turn ID and journal cursor. |
| Bot | Named conversation | Persist the underlying Thread ID. A renamed Bot retains that identity. A different Thread using the old name cannot replace it. |
| Inbox request | Whether a particular question still needs me | Use the [inbox item](../../app/src/session/inbox.ts). Open the actual request and recheck it there. A glance at the note must leave [seen state and alerts](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md) alone. |
| Terminal or background command | Full Process view, or copied text | Resolve a [Process ID](../../durable/processes/README.md) through the paired directory. Surface gaps in bounded output and unpublished changes. Keep Host terminal IDs separate. |
| Session or worktree | Jump back to the working context | The [Session](../../protocol/src/sessions.rs) uses a directory on one Host. A path can be reused. Check the recorded creation time, confirm ambiguous matches and never recreate a missing Session on open. |
| File | Saved bytes or a link | Pin a Working Tree, revision, relative path and digest. Recheck a scoped grant for live reads. Moving a Thread to another tree cannot retarget the reference. |
| Visual or attachment | Follow an explicitly chosen publication or freeze a portable copy | Keep Thread generation and entry ID. Check the Visual handle, revision and SHA-256, or attachment ID, size and a verified content digest. A frozen export uses inert text or rendering and includes only approved bytes. |

**Start from either end.** From a Project or Thread, choose **Mentioned in notes** to see the relevant sentence or ink thumbnail. Tap through to the exact cell. Build this list from the library's explicit references and local edits. The app can show the list beside work on a Host without giving that Host the library. One note can mention several Projects. Removing a Project leaves the note intact.

**A different kind of live cell.** Imagine “Threads waiting on me in this Project”. Store the filter, show partial coverage and require an explicit source relationship. A view in a Session cannot establish Project ownership. A search result creates no backlink until I keep it.

## What travels with the file?

The Dispatcher is the proposed library authority. An answer reference saves a completed answer in the file. Keep transcripts, Terminal scrollback, access grants, tickets, unsent prompts and pending controls out of `.cpr`. For a live Visual or attachment, keep the last verified snapshot while offline and show when it was captured. An export never runs supplied HTML or resolves remote resources.

Three proposed entries under `cells` in `document.json`. These are examples for a future codec. The v3 capture reader accepts only text and ink. Page order and Canvas placements refer to local keys.

```json
{
  "discussion": {
    "type": "weaveReference",
    "target": {"kind": "thread", "dispatcherId": "studio-dispatcher", "threadId": "wt-h0J2Q0eBFkK1wBrrEWZpEg", "generation": "g1"},
    "show": "block",
    "label": "Check the print spacing"
  },
  "shell": {
    "type": "weaveReference",
    "target": {"kind": "process", "dispatcherId": "studio-dispatcher", "processId": "wp-TvBk8sLDbwaQh_8GAs2cMw"},
    "show": "block",
    "label": "Studio terminal"
  },
  "check-spacing": {
    "type": "weaveReference",
    "target": {
      "kind": "thread",
      "dispatcherId": "studio-dispatcher",
      "threadId": "wt-h0J2Q0eBFkK1wBrrEWZpEg",
      "generation": "g1"
    },
    "show": "latestAnswer",
    "label": "Check the print spacing",
    "snapshot": {
      "turnId": "turn-7",
      "completedAtEntry": 93,
      "capturedAt": "2026-12-15T08:30:00+02:00",
      "text": "With the new wall width of 186 cm, leave 42 cm at either end."
    }
  }
}
```

**Freeze** preserves the cell ID, placements and displayed bytes. Pin the displayed generation, turn and completion cursor in the target and set `show` to `frozenAnswer`. Every placement freezes together. To keep following alongside it, add a second reference. An independent copy gets a new ID. If exact provenance cannot be verified, offer a plain copy with a link to the Thread.

**Offline and export.** Show the saved answer, attribution and date. A Block has a label and connection state. A copied terminal selection is ordinary note content. Reading copies contain inert content and omit private routing details. An imported file shows previews until its sources have been verified and confirmed for this library. A prompt or kernel gets only the reviewed selection, even if it includes another Thread's answer.

## Saving answers while the note is closed

The following is a design to test. Weave has the Thread and terminal APIs. It has no Coppermind sync service yet.

1. **Register the reference.** Index only explicitly linked cells. A paired device initially performs refresh while Weave is open. Background refresh with every device asleep would need separate revocable permission for the library to read that specific publication. No general Thread access is implied. Keep note IDs, text and backlinks out of the query.
2. **Find a completed answer.** Project Pi’s ordered entries, associating assistant rows with their input. Commit a candidate only on `turnEnded` with `outcome.kind = completed` and nonempty content. Keep the preceding answer during a later run, pause, failure, interruption or cancellation. An AG-UI stream ending or reconnecting can occur inside the same turn.
3. **Close gaps after a disconnect.** Follow the same Thread from its last verified cursor. Private entries produce legitimate gaps. Deduplicate by generation and completion entry. On reset or unavailable history, retain the previous answer and require a fresh binding before following a replacement generation. Never order by opaque IDs or clocks. Reading a reference must not start a model run.
4. **Commit once per note.** Combine updates for matching live cells, reading copies, digests and the search index under one checked revision. Retrying the same receipt must be harmless. Keep automated updates separate from the person’s edit time and undo history.
5. **Protect edits.** Apply only to the same still-following cell and target. Recheck the latest revision before publishing. A freeze, deletion or retarget wins against an in-flight refresh. An offline freeze carries the exact answer the person saw. Preserve unrelated edits, including unsent ink. Never write a derived preview back into a source note or feed output into a new turn.

## What to prove first

After capture and note-to-note links, test a full Thread and Terminal on a physical iPad with the same work visible on the Mac. Start both outside a Session, then open them in two Sessions. Move the cells, change resources while awaiting approval, switch views mid-draft, answer once and type into one Terminal. Test takeover and explicit handback. Lose a launch acknowledgement. Remove the reference and end the Session. Check that no command or input was duplicated and that work survived.

Close the note, finish one answer and start a failing turn. Reconnect the phone and open the downloaded file offline. Verify the completed answer and the absence of history and scrollback. Place a second answer reference and an independent copy beside the first. Race another completion with a freeze on the iPad. Check the frozen text, live answer, independent copy, export, search results and revision count. Repeat after journal pruning and a conflicting ownership claim. No case may create a replacement process.

**In-memory check, 15 December.** Starting with two references showing 39 cm, applying the 42 cm answer before or after freezing one reference at 39 cm left the same frozen answer, the other reference at 42 cm and an unrelated ink draft unchanged. A subsequent failed turn left the answer in place. This checked the example data only. Live refresh, reference encoding and the two-device trial remain to be built.
