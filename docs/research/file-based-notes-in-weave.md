# Notes in Weave

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295/plan-file-based-notes-apple-pencil-canvases-and-notebooks-in-weave) · Proposal for review · 14 December 2026 · Revised 17 December 2026

**Today** the app saves text and ink on this device. Shared search, sync, inline work and code cells below describe intended behavior. See the [client review and concurrent edits experiment](2026-12-17-client-consolidation.md#coppermind) for the boundary between capture, storage and execution.

**Capture an idea anywhere in Pencil or text, then find it and connect it later.** That is the first release. A useful test is whether I reach for Weave when I have ten seconds, no keyboard, no network and no idea which Project this belongs to.

**One note, one Coppermind file.** Write locally and sync through the Dispatcher. Keep the drawing editable in PencilKit and readable elsewhere. Use **Page** to read, write, draw and run code. Use **Canvas** to arrange those same cells in space. Opening a note requires no Computer. Apple Files access is out of scope.

**[Architecture decision](../adr/0046-devices-save-notes-and-the-dispatcher-keeps-the-library.md).** The device saves first. My Dispatcher stores and indexes the shared library. Mac, iPad and iPhone keep recent and pinned notes offline and fetch others on demand. Hosts get only what I send. Start with the new format and leave old files untouched.

**[Implementation plan](#implementation-plan).** Build local Page capture and recovery, then sync, retrieval and links. The rest of the examples show where those foundations need to lead. Canvas editing, interactive Blocks, cell inputs, agent workflows and notebooks come after the first release.

**First build.** Put one sheet behind **New note** on a physical iPad. Let me write, type a caption, swipe it away, then retrieve it from Recent after a restart in airplane mode. Export one `.cpr` and check its reading copy without Weave. This tests the two things a polished mockup cannot tell us, whether the pen feels right and whether I trust the save.

## One note over a week

Follow [Three prints above the desk](notes-example/three-prints.cpr), a self-contained example. [See how to read it](#inspect-a-real-example) without a Weave build.

1. **At the desk, offline.** I tap **New note** on the iPad and draw three prints. In a text cell below it I type three short paragraphs about the mountain print, the sunset and how much space to leave. I lock the iPad. Weave has already saved the strokes and words locally. I gave it no title or folder.
2. **On my phone.** After the iPad syncs, I find the sketch in **Recent** by its thumbnail. I name it *Three prints above the desk*. Weave suggests my earlier *Studio* note alongside a matching sentence about the wall. I choose **Insert live reference** for *Studio → Wall*. From *Studio* I can now find the sketch through its backlinks.
3. **On the Mac.** I open the sketch beside a thread. I select the sketch and the measurements and ask “What if I leave 6 cm between frames?” The agent shows which values came from the note and which it assumed. I can keep the explanation, ask for code, or leave the note untouched.
4. **At the desk again.** I put the sketch, my three paragraphs and the measurements side by side on Canvas. On Page I insert a Python cell under the question, try 6 cm and 8 cm gaps and read the answer under the code. I go back to 6 cm and write down the decision. Moving the sketch on Canvas leaves the calculation where I put it on Page.
5. **Before ordering.** I keep an independent copy of the 180 cm measurement beside the decision. I measure again and correct the live card on Canvas to 186 cm. *Studio* now says 186 cm too. The copy still says 180 cm, which explains why the saved calculation gave 39 cm per side. I can update the input and run it again when I'm ready.

Capture, linking, copying and editing a live reference must all work without a model.

## What you see

| Where | Action | What happens |
| --- | --- | --- |
| Home, sidebar or phone rail | **New note** | One action opens an empty sheet. The first stroke creates an ink cell. The first keystroke creates a text cell. No picker, keyboard in the way, network spinner or empty file on cancel. |
| Anywhere in the app | **⌘K → New note** or **Find notes** | Quick capture returns to the work underneath when dismissed. On iPad a Pencil target stays within reach while a thread is open. |
| Notes | **Recent**, **Unfiled**, **Pinned**, search | Show a title or first line, ink thumbnail, date and any outstanding save state. A blank title is fine. An ink-only note needs no title, caption or transcription. |
| A note | Type `[[`, select text or select an ink cell | Find another note, heading or cell, link to it, or create the missing note. Show the sentence around each backlink or a thumbnail for an ink cell. Opening a link has a way back to the same place. |
| A Session | **New Block → Note** or **Open beside** | Open an existing file next to a thread or terminal. Closing the Block or ending the Session leaves the file and any pending save intact. |
| A Thread or terminal | **Insert in note** | Put the full interactive Block in a cell. Type, send, steer or answer requests in context. Use the cell handle to move it. |
| An agent answer | **Reference answer** or **Freeze** | A reference follows the latest completed answer in its Thread. Freeze the displayed answer to keep it with a decision. **Make independent copy** gives me editable material. |

**Notes** is an entry point into files, including files that have never had a Session. Unfiled shows captures I have yet to organise. Recent, pins and backlinks are views. Weave's [Inbox](../../CONTEXT.md#work-while-the-person-is-away) remains the place for things needing attention. Capturing a thought should create no work to clear.

**Finding the note is half the feature.** For “that sketch from Tuesday”, filter Recent by date and drawings and scan thumbnails. For “the 180 cm wall”, match typed text and captions, then jump to the cell. If the measurement exists only in handwriting, I can browse the drawings by date and thumbnail. For “where did I use that measurement?”, follow the backlinks on the Wall heading. Show unresolved links and let me choose among same-name notes. Later, let me save these searches, make a daily note from a template and gather open tasks across files. Try a small map of nearby links before building a graph of everything.

On the Mac, use the keyboard and split the note beside its sources. On iPad, let the page fill the available width and keep tools away from the writing hand. On iPhone, prioritise one-handed capture, search, photos and reading one Block at a time. Later, take text, URLs and images from the system share sheet and expose capture to Shortcuts. [Apple Quick Notes](https://support.apple.com/guide/ipad/ipad5d91fd88/ipados) sets the speed target. The system corner and lock-screen gestures are outside this proposal.

## Ink cells

**Every saved stroke belongs to an ink cell.** On a blank Page, the first stroke creates one under the Pencil tip. Keep writing or drawing in that cell across pen lifts, pauses and tool changes. On Canvas, drawing in empty space creates an ink cell with a placement there. Drawing inside an existing ink cell edits it everywhere it appears.

To sketch beside a calculation, put an ink cell next to it on Canvas or immediately above or below it on Page. The two can share a Section. Text, images, code and results have no ink layer. Reflowing a paragraph or rerunning code leaves the drawing intact.

- **Insert drawing** adds an ink cell after the current cell. Between paragraphs, offer **Split and insert here**. Undo restores the passage in one step. In a focused text field, respect the system Scribble setting for text input.
- Pencil writes, fingers navigate and pinch, a resting palm does nothing. Honour the system drawing preference and provide explicit finger drawing. Include pen, highlighter, eraser, lasso, undo and redo, plain, ruled and grid paper. Respect double-tap and squeeze preferences where available. Every gesture needs a visible alternative. See [Apple's Pencil and Scribble guidance](https://developer.apple.com/design/human-interface-guidelines/apple-pencil-and-scribble).
- Lasso strokes to move them within the drawing. Use the cell handle to move or link the entire drawing. Offer an optional typed caption for accessibility and search. Keep capture, editing, sync and export independent of handwriting recognition.
- Prototype [PencilKit](https://developer.apple.com/documentation/pencilkit) inside the real Tauri shell first. Use one native `PKCanvasView` for the active ink cell, inert previews elsewhere, and local native checkpoints. Avoid streaming touch samples through React or the Host. Test scroll, clipping, keyboard, floating Blocks, rotation, split view and undo ownership. A [Swift plugin](https://v2.tauri.app/develop/plugins/develop-mobile/) is a way in. It does not prove an inline view will stay aligned. Compare a native full-page editor if it drifts. A modal sketch attachment alone falls short.

### How ink grows

**On Page, the writing surface fills the available width and grows downwards.** As the Pencil approaches the bottom, add space below the tip and move the following cells down. Keep the line being written still. Inside a Section the available width is the width of its contents.

**On Canvas, the same drawing can grow in any direction.** Extend the active cell as a stroke crosses an edge. If I add another print to the left of the three in the sample, the first three stay where I drew them. Leave nearby cards in place. Once I finish editing that cell, a fresh stroke on empty Canvas starts a new one.

**Proposed fit when switching views.** Keep strokes in the drawing's own coordinates. Its bounds can extend left or above the original origin. Fit the entire drawing to the Page width at a uniform scale and offer zoom for small details. Defer any change of scale until the Pencil lifts. A narrower window changes the view only. Save the full drawing and its full preview in the same ink cell, regardless of the zoom or crop on a particular device.

**Check on iPad.** Write through the bottom edge with a paragraph below. Extend the sketch left and above on Canvas, then return to Page in narrow Split View. Check the last stroke, the positions of the original prints on Canvas and the paragraph below the drawing. Reopen the exported note and check that its portable image includes all the ink.

## One note, two views

A [Cell](../../CONTEXT.md#notes) is what I can pick up, link to and edit. The note owns each cell once. **Page** lists the top-level cells in reading order. A **Section** is a cell with its own ordered list of cells. **Canvas** holds placements, each with its own position, size and a cell ID. An ordinary note opens on Page with a caret or a place to draw. I only need to see cell boundaries when I want to work with them.

A notebook is a Page with code cells. Adding the first calculation leaves my cursor in the same document. It needs no conversion, new tab or choice of notebook type. The first time I ask to run code is the first time Weave needs to ask where to run it.

### What moves together

| If I… | What happens |
| --- | --- |
| Type three paragraphs, paste a list and press Return | I still have one text cell. Paragraphs, headings, links, lists and code fences are Markdown inside it. The handle moves the whole passage. |
| Draw a picture | The whole drawing is one ink cell. A cropped view can show a detail without cutting up the drawing. |
| Insert a code cell and run it | The code and its last saved output travel together. The output sits directly under the code on Page. **Keep result** makes an independent snapshot if I want to keep a finding across later runs. |
| Place a cell on Canvas twice | Both cards show the same edits. Each can move or resize independently. **Make independent copy** creates a new cell with its own content. |
| Write directly on Canvas | The new cell has a placement. **Add to Page** puts that same ID at the point I choose in the reading order. |
| Put a Thread or terminal on Page or Canvas | The cell holds a reference. Every placement works with the same running source. Removing a placement leaves it running. |
| Reuse a cell from another note | Choose a link, a live reference or an independent copy. The choice applies to this insertion. |
| Use a measurement in a calculation | Choose the measurement as a [cell input](#use-another-cells-content). The calculation can tell me when its saved result used an older value. |

The title belongs to the note, coordinates belong to placements and strokes belong to ink cells. A Session Block can show the note and close without losing a cell.

### Live references and independent copies

From the cell handle or a search result, choose how to use *Studio → Wall* in *Three prints*. The same choices work for a passage, drawing, Section or calculation.

| Action | What appears in Three prints | What an edit changes |
| --- | --- | --- |
| **Link** | A label that opens the source | The label belongs to this note. Follow the link to edit the source. |
| **Insert live reference** | An editable cell labelled *Live · Studio → Wall*, with **Open source** | Editing here or in Studio changes the same source cell. Moving or removing the reference affects only Three prints. |
| **Make independent copy** | A new local cell with the current contents | Each note can change or delete its own cell independently. There is no automatic refresh. |

**One owner.** A reference to a cell in another note has a local ID for its place on Page or Canvas and a target identified by the source note ID and cell ID. Keep the source label visible while editing. Only the source owns the text, strokes or code. Rename the note or move the source cell into another Section and the reference still resolves. A reference to a Section shows its ordered children. If following references would revisit a cell on the current path, show a link there and stop expanding.

**Copy and detach.** Making a copy leaves the original in place. Give copied cells and Section descendants fresh IDs, redirect internal links within the copy and include their assets, editable ink and saved outputs. Keep ordinary links out to other notes. Freeze nested live references as labelled snapshots by default and show what will be included before copying. **Detach** is a proposed shortcut that replaces one reference in place with local content, preserving its local ID and placements. Removing a reference never deletes the source.

**Offline references.** With the source cached, edits from either note go to the same local draft and sync against the source revision through the Dispatcher. Display pending changes wherever the cell appears. Check concurrent edits and deletion against that revision on reconnect. If only the packaged preview is available, label it **Last saved**, keep it read-only and offer to copy the available content. Explain when only a rendered image is available. A deleted source leaves a visible broken reference with its last saved preview. Never recreate the source or silently detach it.

### References to work in Weave

**Threads and Terminals are fully interactive inline from their first release.** I can type in a Terminal, follow a conversation, send another prompt or answer a request without leaving Page or Canvas. A cell points to a native Thread or Process. Removing it leaves that work alone.

**A note can start work without a Session.** Choose a new or existing Thread directly from Notes. Offer the current Session as an optional home. Use the same [Working Tree, Environment and Computer choices](../specs/wve-309-thread-v2.md#resource-selection) and placement review as the rest of the app. Existing references keep their original identities wherever I open the note.

**An answer reference follows the latest completed answer until I freeze it.** The measurement changes from 180 cm to 186 cm. The Thread's next answer changes my live reference from 39 cm per side to 42 cm. If I'd already frozen the first answer, it would still read 39 cm. Neither action reruns the calculation. An independent copy is mine to edit.

**Save that answer in the `.cpr` automatically.** It is available for offline reading, search and export. Leave the full Thread history and terminal scrollback out. The [proposed background update](coppermind-weave-references.md#saving-answers-while-the-note-is-closed) keeps the last completed answer through a later failure or interruption and protects a freeze made offline.

[Explore references to work in Weave](coppermind-weave-references.md) for the difference between a whole Block and one answer, input on iPad, what happens offline and how to find notes from Projects, Bots, inbox requests and files. These capabilities follow the first capture and linking release.

### Sections and callouts

Select the drawing, the three-paragraph passage and the calculation on Page. Choose **Turn into callout**. Weave wraps the selection in a Section, gives it the callout appearance and offers a title. I name it *Print layout*. I can move all three cells together, link straight to the calculation or put just the drawing on Canvas.

**A callout is an appearance of a Section.** Select an existing Section and choose **Callout** to change just its appearance. **Plain** removes the emphasis and keeps the Section. **Ungroup** removes the Section itself and puts its children back in its place, in order. Each child keeps its identity. If a link or card points to the Section itself, show what would lose its target before ungrouping and allow cancellation.

The proposed rules for nesting are deliberately small.

- Only Sections contain other cells. A Section may contain another Section. Headings and lists stay inside text, strokes stay inside ink and saved output stays with its code. Typing a heading or indenting a list never creates a Section.
- On Page, wrap consecutive cells with the same parent. For a partial passage, offer to split it first. A nested cell has one structural parent. A Canvas-only cell may have none. Reject missing children, duplicate ownership and cycles, including moving a Section inside one of its descendants.
- **Show separately** on Canvas adds a placement. **Move out of Section** on Page puts the cell immediately after its former Section, at the same level as that Section. Grouping cards on Canvas only affects their arrangement. Links, embeds and placements never add parents.
- Folding hides the contents in that view. Search can reveal a match inside a folded Section. **Run all** and Page export walk each Section in order at its position on Page, even when folded. Preview the count of code cells, including hidden ones, before running. Never follow references or Canvas placements to find more code.

I would try columns and other layouts as Section appearances only if changing back to **Plain** keeps the same contents and reading order. Tables and embedded canvases need their own design before assuming that rule fits.

### Try a split

In the sample, `question` is a single text cell. Drag it on Canvas and all three paragraphs come along. On Page, put the caret before “How much space…” and choose **Split cell**.

| | Page order around the edit | Canvas |
| --- | --- | --- |
| Before | sketch → **question** (three paragraphs) → calculation | One card for all three paragraphs |
| After | sketch → **question** (two paragraphs) → **new cell** (one paragraph) → calculation | The first two paragraphs stay put. The question gets its own movable card below them. |

**Keep incoming references on the first part by default.** The first part keeps the original ID. The second gets a fresh ID. At the split, show affected links and live references and offer **Redirect to new cell**. For example, send the link from *Shopping list* to the last paragraph while *Studio* still shows the first two. Links written inside the passage travel with their text. Frozen excerpts and independent copies keep their contents.

**Proposed redirect behaviour.** Show which notes will change. Retarget the selected references by ID, leaving their local labels and placements intact. Offline, mark the backlink list incomplete and queue only the redirects I chose. On sync, publish the split before applying redirects. Recheck the referring cells against their base versions. Show a conflict if I changed the reference on another device. Undo restores text, order, placements and still-matching redirects together. Later links to the new cell need review before it disappears.

Inside a Section, both halves stay together as consecutive children. A card showing the whole Section updates in place. For each direct placement of the original text cell, add the second card in the nearest free space below it. Leave unrelated cards alone. Splitting a cell that appears only on Page creates no placements. Splitting a Canvas-only cell leaves it off Page. Reject an empty split or one inside a fenced block. Test moves, splitting and undo against a note with two placements and an incoming link before settling these defaults.

## One Coppermind file per note

**Keep `.cpr`.** Give each note a stable identity from the first stroke. The note owns its page order, spatial arrangement, text, attachments, editable ink, previews, calculations and saved results. Moving, backing up or exporting the note takes one file. A link to another note stays a link. It does not copy the rest of the library into this file.

The first draft made the Markdown, drawing, canvas and notebook independent files on one Host. That made it easy to edit individual files elsewhere, but moving a note meant finding every companion file and keeping their revisions together. One document makes a useful promise. If I take a copy, I can open exactly what I saw, even if the Host, original thread or linked note has gone away.

**Start with v3.** Use a [ZIP container](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT) with the Coppermind extension and a versioned `document.json`. Retain the original `coppermind.document` kind. The container version is independent of React, BlockSuite and PencilKit releases. The first writer needs only text, ink, links, reading copies and the manifest. Preserve other supported entries on round trip. Refuse a write that would discard anything the reader cannot preserve.

### Inspect a real example

[three-prints.cpr](notes-example/three-prints.cpr) contains the end state of the story. Extract the sample with a ZIP reader and open `read.html` in a browser. Compare *Original measurement* (180 cm) with *Studio → Wall* (186 cm). The reading copy works by itself, including on a computer without Apple frameworks. [studio.cpr](notes-example/studio.cpr) is the separate source note. Extract it into a different directory to inspect the original cell. These examples demonstrate the stored relationship. Their reading copies are static. In the product, **Share readable copy** should produce one directly.

From the repository root, this opens a fresh copy on the Mac.

```sh
sample_dir="$(mktemp -d)"
unzip -q docs/research/notes-example/three-prints.cpr -d "$sample_dir"
open "$sample_dir/read.html"
```

| Inside this one file | Role |
| --- | --- |
| `document.json` | Document ID, metadata, cells keyed by ID, Page order, Section children and appearance, Markdown source, asset references, Canvas bindings and SHA-256 digests of the other entries |
| `assets/prints.drawing` and `assets/prints.png` | Editable [PKDrawing](https://developer.apple.com/documentation/pencilkit/pkdrawing-swift.struct) and the same revision rendered to a portable image |
| `three-prints.canvas` | [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/) nodes, geometry and edges. File nodes point into Markdown for other readers. The loose text node also contains a readable copy of its cell. |
| `spacing.ipynb` | The source and saved output of the Page’s `margin` cell in [Jupyter format](https://nbformat.readthedocs.io/en/latest/format_description.html). Extract it to run in Jupyter or [Colab](https://research.google.com/colaboratory/faq.html). |
| `studio.md` | A readable preview of just the referenced Wall cell at the example revision `studio-r2`. The rest of Studio, including its Light cell, stays in the source file. |
| `three-prints.md` and `read.html` | Generated reading copies. Markdown uses relative links to packaged files. HTML includes the drawing, measurements and result in one script-free page. |

**Trace one edit.** The sample manifest contains nine cells. This excerpt shows the top level and the Section that holds the first three pieces of content.

```json
{
  "page": ["layout", "original-width", "choice", "todo"],
  "cells": {
    "layout": {
      "type": "section",
      "title": "Print layout",
      "appearance": "callout",
      "children": ["prints", "question", "margin"]
    }
  }
}
```

Changing `cells.layout.appearance` to `plain` keeps the same child IDs, links, Canvas cards and execution order. Follow the link from *Decision* to the calculation inside *Print layout* to check. The HTML reading copy shows the callout. The Markdown copy uses nested headings so the hierarchy stays readable even where the emphasis is lost. An unfamiliar appearance can fall back to plain while preserving the original value.

The `sketch` card and the first child of *Print layout* both point to the ink cell `prints`. Its editable drawing, PNG and caption stay together. The adjacent passage is a separate text cell. The `arrangement` card points at `question`. Edit its third paragraph and the app changes `cells.question.source`. Drag the card and only its geometry in `three-prints.canvas` changes. The measurement reference `wall` and loose thought `thought` live on Canvas alone. A title or heading can change without breaking these bindings.

The Canvas card `wall` points to a local reference with `mode: "live"`. Its `noteId` matches Studio's document ID and its `cellId` selects Studio's `wall` cell. On Page, `original-width` is an ordinary text cell with its own source. It has no write path back to Studio.

The Page's `margin` cell points at `spacing.ipynb`. Look up the code by that same ID inside the file. This keeps one editable source and output for the calculation. Markdown, HTML and the text displayed by external Canvas readers are regenerated from the same revision on save. Editing an extracted copy leaves the note alone. A later import must show changes before replacing anything.

**A portable promise for ink.** Commit the [PencilKit](https://developer.apple.com/documentation/pencilkit) bytes, bounds, scale, paper colour or ruling, caption and a legible PNG together. The Apple device that edits the ink renders the image. A Linux Dispatcher can store and serve it without interpreting the strokes. If rendering fails, keep the original locally and retry. Never publish fresh ink with a stale preview. An older reader can show the image and preserve unsupported strokes verbatim. Reading the image requires no transcription. Offer a PDF for printing later.

**Links and exports.** Store a link's target and human label independently of titles and filenames. A heading link can also identify a heading within a cell. For a reference to another note, package a labelled preview of the referenced cell and its source revision on save or export. A readable export freezes the included material. [Interactive Blocks](coppermind-weave-references.md#what-travels-with-the-file) export as inert descriptions with any chosen excerpts. Show exactly what a share includes. Leave unrelated source material, old revisions and hidden metadata out. Treat live references in an imported file as previews until the person confirms the source in their library. A note may link to a Project or thread without belonging to its lifecycle.

Preserve [CommonMark](https://spec.commonmark.org/0.31.2/) and [GFM](https://github.github.com/gfm/) inside text cells. Offer Markdown with relative links and image assets for export. Preserve front matter, tags, aliases, [Obsidian links and block references](https://help.obsidian.md/links), [embeds](https://obsidian.md/help/Linking%2Bnotes%2Band%2Bfiles/Embed%2Bfiles), math and unknown syntax on import where possible. Report lossy conversions. Opening an Obsidian vault in place is outside the first release.

**Read defensively.** Bound member count, sizes and expansion before and during decoding. Reject duplicate or escaping paths, symlinks, missing required entries and digest mismatches. Digests detect corruption. They confer no trust. Treat embedded content as untrusted data. Render supported fields through the app's inert views. Never execute an imported HTML preview, script or notebook on open. Preserve unknown optional fields and attachments. Refuse destructive resaves of versions the app cannot understand.

## Implementation plan

Use the existing Weave app and Dispatcher. The following are starting implementation choices for [ADR 0046](../adr/0046-devices-save-notes-and-the-dispatcher-keeps-the-library.md). No new service, Host installation or Apple capability is required for note capture.

| Component | Responsibility |
| --- | --- |
| React in the [app shell](../../app/src/components/app-shell.tsx) | Mount Notes independently of pairing and Session selection. Start with a Markdown editor per text cell and render the same document in every view. Keep selection, focus, viewport and incomplete typing local to the editor. |
| iPad native view through [the platform interface](../../app/src/app/platform.ts) | Swift and PencilKit own the active stroke, hit testing and drawing checkpoints. React supplies the cell's visible bounds and shows previews elsewhere. Commit drawing bytes natively. Send the page a revision and preview handle. |
| Shared Rust document library, proposed `weave-coppermind` | One implementation of document IDs, edit operations, validation, package reading and writing, three-way merge and extraction of searchable content. Link it from the [Tauri core](../../app/src-tauri/Cargo.toml) and [Dispatcher](../../dispatcher/Cargo.toml). Keep UI, transport, storage and Apple APIs outside it. Treat drawing bytes as opaque. |
| Tauri core on each device | Own one working copy per library and note ID. Persist edits, asset references, the common base, conflicts and pending uploads in app-private storage. Expose typed edit and read operations to React. Recover without a network or web view. |
| [App Dispatcher client](../../app/src/host/dispatcher.ts) and [protocol](../../protocol/src/dispatcher.rs) | Use the existing authenticated route and generated types. Carry catalogue changes, search, bounded package transfers and conditional writes. Resume from the core's durable queue on reconnect. |
| [Dispatcher](../../dispatcher/src/api.rs) | Order accepted revisions per note. Keep immutable packages and SQLite metadata. Derive text search and backlinks from accepted content. Send small change notices. |

**Local save and published file.** The device records edits in a SQLite transaction, including a monotonically increasing local edit number. Flush large immutable assets before committing their references. A completed stroke can be durable locally before its PNG is ready. Generate the PNG from that exact drawing revision before packaging. A checkpoint, export or upload assembles one complete `.cpr` from a consistent snapshot. An acknowledgement advances the base only through the submitted edit number. Newer edits remain queued. A crash must never require replaying network requests to recover my writing.

**One writer for each shared revision.** The Dispatcher compares the submitted base revision with the current one. On a mismatch it returns the current revision and leaves both drafts intact. The device fetches that package, runs the [cell merge](#when-two-devices-edit-offline) locally and resubmits against the new base. Only one upload per note is in flight from a device. A lost response retries the exact request before merging anything. The Dispatcher can later use the same conditional write path for saved answers.

### Offline availability

Keep a small local catalogue. Download complete recent and pinned packages in the background on **all three devices**. Prioritise an explicit open. A pin requests a download. Show **Available offline** only after verifying the complete package. Fetching a note includes its embedded previews. Following a link to another note fetches that source separately.

Keep the last good copy while updating it. Evict only clean, closed notes outside Recent and Pinned. Protect drafts, pending writes, unresolved versions and their merge bases regardless of age. Under storage pressure, pause downloads and report what is missing. Offline search covers downloaded content and catalogue titles. Online search covers the shared library. An uncached hit stays visible and can be opened on reconnect.

## A library shared through the Dispatcher

**The proposed library belongs to the person's Dispatcher.** A phone can find a sketch the iPad synced even if every Host is asleep. No one chooses a Host, Project, directory or Session to take a note. A Computer becomes relevant when the person approves execution.

| Owner | What it keeps and does |
| --- | --- |
| Device | Immediate edits, durable unsent changes, recent and pinned documents, local search, Pencil input, undo and its own viewport. Show **On this iPad**, **Syncing**, **Synced** or **Review both**. |
| Dispatcher | The person's library, durable `.cpr` revisions, change history, retry receipts, deletions and a searchable catalogue of titles, headings, tags, typed text, ink captions, links and backlinks. It runs no agents or kernels. |
| Thread | Pi Durable owns the conversation and requests. Only the reviewed selection crosses into its journal. |
| Computer | An approved Process can run the kernel with the chosen inputs and grants. A Host or Computer gets no access to the library by joining. |
| Session | A proposed `weave.note` [Block](../../app/src/session/blocks.ts) points to a Dispatcher and note ID, optionally a cell. Its Host keeps the layout. The app resolves the reference through its own pairing. No note body or file path goes into the layout. |

The [Dispatcher already pairs devices](../adr/0030-the-dispatcher-is-the-hub-hosts-dial-out-to-it-and-devices-reach-every-host-through-it.md) and [keeps shared state for the inbox](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md). Add a proposed `notes` feature to [its existing API](../specs/wve-175-dispatcher.md#its-api) with explicit device access checks. An authenticated Host alone does not qualify. Library traffic ends at the Dispatcher. Conversations go to Pi Durable. Kernel launches go through the same Process and placement checks as other commands. The [Host directory listing API](../../protocol/src/files.rs) stays independent.

This extends [the Session model](../adr/0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md) with a Block whose content exists independently of the Session's Host. The same note can appear in Sessions on different Hosts. Two views on one device share its working copy. Closing the last Block or deleting a worktree leaves the note intact. With the Host away, open it from Notes. With the Dispatcher away, keep taking notes in the [Tauri app](../adr/0033-the-ipad-and-iphone-run-the-macs-tauri-shell-and-capacitor-goes.md) and show which results are available locally.

**Live updates between notes.** Index the source IDs for backlinks. When a source note changes, use Dispatcher invalidations to refresh open references. Saving through a reference commits the source note. Moving the card commits the containing note. Other files keep their last packaged previews until their next save or export. This avoids rewriting every referring file or creating an endless chain of saves. If a thread uses a reference, include only the selected content and identify the source revision. A proposed edit must name the note it would change. Opening a reference never runs code.

### From first stroke to another device

1. **Capture.** Add a local route alongside the [pairing screen](../../app/src/components/app-shell.tsx). Allocate a note ID on first input. Journal completed strokes and text edits in app-private durable storage before showing a local save. Checkpoint on backgrounding too. Never rebuild a ZIP on each pen sample. Before pairing, show only local captures. Offer to bring them into the library when the person pairs.
2. **Publish.** In the background, freeze a local revision and build a complete package. Send bounded chunks with a digest over the existing paired connection. Commit against the last known revision, or create only if absent. Bind the retry key to the Dispatcher, device, note and exact payload. A repeated request returns the stored outcome. Only acknowledge the bytes actually submitted. Later pen strokes stay pending.
3. **Make the save durable.** Stage and verify the package, persist it under an immutable revision, then atomically advance the SQLite pointer, change sequence and receipt. A crash before publication leaves an unreferenced file and the previous revision intact. Retain previous revisions for recovery. Back up the referenced packages and the catalogue consistently. Search and backlinks can be rebuilt. Retry and deletion history must survive restore too.
4. **Catch up.** Return a library snapshot with a cursor. Send small invalidations like [the inbox watch](../specs/wve-175-dispatcher.md#its-api). Fetch changes after the saved cursor on reconnect, including deletions. Refresh from a snapshot when the cursor expires. Keep unsent work during refresh. Start with full packages in chunks. Measure the cost of one-word edits in image-heavy notes before borrowing [incremental transfer](../adr/0037-the-dispatcher-pulls-the-persons-dotfiles-from-git-and-syncs-hosts.md).
5. **Resolve competing changes.** Compare both drafts with the last shared revision. [Merge changes to separate cells automatically and show both versions of a changed cell](#when-two-devices-edit-offline). Never silently overwrite concurrent handwriting, restore a deleted note or retry a code execution. If storage fills, report the failure and keep the last durable copy.
6. **Find it.** Combine local drafts with Dispatcher search, letting local changes supersede older hits by note ID. Search [⌘K](../../app/src/session/work-index.ts) by title and provide **Search notes** for text and captions. Filter by date and by the presence of ink cells. Show a thumbnail when the note has only ink. Mark incomplete results offline.

**Trust boundary.** The person's Dispatcher may read and index note contents, including saved answers. A newly paired phone can find a passage before downloading every file. Hosts get only what I send. Showing a Host's Block in a note gives it no access to the rest of the Page or Canvas. Keep search results, note bodies and strokes out of logs, push payloads and automatic Host syncs. Scope local data to the pairing. After revocation stop syncing, isolate earlier material and preserve recovery for unsent work. A new Dispatcher never inherits it silently.

**First protocol contract.** Advertise `notes` at hello. A [Dispatcher connection](../../dispatcher/src/api.rs) can authenticate as a Host or a device. Require a current paired device for every library operation, including search, watches and staged transfers. Reject Host credentials and ambiguous identities. Invalidate outstanding work on revocation. Keep capture and export working against an older Dispatcher.

| Operation | Contract to test |
| --- | --- |
| List, watch, catch up | Page through a consistent catalogue at a cursor. Changes after it include deletions. A missed notice or expired cursor never discards a draft. |
| Search, follow a backlink | Return note and cell IDs, revision and a short match. Recheck the target when opening a newer revision. |
| Fetch, stage | Bind chunks to a specific revision or upload and device. Bound outstanding bytes under the [WebSocket limits](../../remote/src/websocket.rs). Verify sizes and digests. Reject incomplete uploads. |
| Commit, delete | Compare the base and publish once. Look up an existing receipt before checking a stale base. Reject reuse of a request key for different bytes or intent. A deletion records a tombstone. |

### When two devices edit offline

**Merge edits to different cells automatically. Show both versions when the same cell changed on both devices.** Compare stable IDs with the last common revision. The unit of comparison for a live edit is the cell in its source note, wherever I was looking at it.

| iPad | Mac | On reconnect |
| --- | --- | --- |
| Add strokes to the sketch | Edit the question below it | Keep both edits. The drawing's new strokes and rendering travel together. |
| Rewrite the first paragraph | Rewrite the third paragraph of that same text cell | Show the two passages side by side. They still belong to one cell. |
| Change the width through a live reference | Edit the same width in *Studio* | Resolve it once in *Studio*. Both notes reflect the choice. |
| Move the reference on Canvas | Edit the source width | Keep the position and the new width. |
| Split the question and redirect a link | Edit the original passage | Show the split and the competing passage together. Hold the redirect until the split is resolved. |
| Freeze the answer I see | A new answer arrives automatically | Keep my frozen answer. The automatic refresh applies only to references that still follow the Thread. |

**Proposed review flow.** Show the two versions with their device names. Offer **Use iPad**, **Use Mac** and **Keep both**. For the last choice, let me choose which version keeps the original ID and backlinks. Give the other a new ID. Identical edits need no choice. Keep differing ink drawings intact. Treat deletion versus editing, incompatible ordering and a missing base as review cases. Preserve both drafts until the resolution is saved.

For a merge, validate the resulting Section tree, Page order, Canvas bindings and asset references as a whole. Regenerate reading copies, digests and search entries from the result. A stale rendered preview alone should never count as an edit to a source cell. Publish against the latest known revision and recheck if another device saved meanwhile.

## How it grows

### Arrange the same cells

Select and reorder cells by handle or keyboard. Start with Markdown, ink and attachments. Add folding and an outline for Sections, then tables, equations and diagrams without hiding their source. Use the app's [inert rendering rules](../../app/AGENTS.md) for external material. Later, support scanned pages, PDF annotations and audio with time-linked text. Retain originals.

Borrow [AFFiNE's page and edgeless interaction](https://blocksuite.io/components/editors/edgeless-data-structure). **Show on Canvas** places a cell. **Remove from Canvas** removes that placement. If it is the last place the cell appears, offer to move it to Page or explicitly delete it. **Delete cell** warns about existing references. A missing link stays visible and can offer to recover a saved snapshot. Reordering Page leaves card positions intact. Show unplaced cells in a tray. Opening Canvas for the first time can show a temporary arrangement without writing a file.

JSON Canvas has no standard freehand stroke node. Export ink as a positioned image with the editable drawing in the package. Preserve unknown fields and unsupported nodes on round trips.

### Use another cell's content

Cells can use other cells as inputs. In *Three prints*, I could select **180 cm** in *Studio* and name it **Wall width**. On Page I pick that value for a calculation. On Canvas I can trace which measurements it uses. Drawing an ordinary arrow or moving the cells has no effect on the calculation.

**Trace** is the default action on a live result. Show its source and inputs. In [the example](coppermind-cell-inputs.md) and its [Coppermind file](notes-example/spacing-inputs.cpr), correcting the wall to **186 cm** makes the spare width **84 cm**. The last Python result stays at **39 cm per side** with **Input changed**. Trace shows it used **78 cm**. The new measurement reaches a Thread or kernel only when I send it.

### Run code on Page

**Insert code** adds a runnable cell after the current cell. Inside a passage, offer **Split and insert here**. I can keep writing below the output, insert ink above it or place the calculation on Canvas. For a full notebook workflow, interleave prose and code on the same Page, share a kernel across its code cells and offer **Run all** in Page order. Each code cell runs once regardless of how many Canvas cards show it. Canvas-only cells are outside that order. Moving cells, switching views and opening the note never start a run. Ordinary Markdown code fences stay inert. **Run all** skips interactive Blocks and answer references.

Import a Jupyter notebook as a Page. Map each Markdown cell to a single text cell even if it contains several paragraphs. Keep code cells and their saved outputs together. Preserve nbformat 4.5 IDs where possible, raw cells, attachments, metadata and unfamiliar output types. For **Export Page as .ipynb**, walk Page order, include ink previews, saved answers and descriptions of interactive Blocks in Markdown cells and flag anything that cannot round-trip, including Canvas positions. The sample's `spacing.ipynb` holds just the calculation. A full Page export would also include the sketch, text and decision.

**Run** shows the Working Tree revision, relative directory, Environment version, Computer, lifetime, cost and kernel before approval. Start with a Python kernel using [Jupyter messaging](https://jupyter-client.readthedocs.io/en/stable/messaging.html). Manage it as a persistent [Process](../../durable/processes/README.md). A kernel needs a separate, scoped execution channel. Send just the chosen code and inputs. Bind results to the note revision, cell ID, input versions, Process ID and execution ID. Save them through the app. If the cell changed, keep its earlier output separately. Reconcile missing receipts by ID before offering another run. Interrupt, reconnect and shut down explicitly.

Running a cell lets it act with the kernel's access to files, credentials and the network. Show the target and ask before running unfamiliar code. Opening files, attaching to a running kernel and receiving agent suggestions never execute code. Distinguish saved results from live state. Render text and images safely, limit output, and keep active HTML and scripts inert even when present in the file. See [Jupyter's trust model](https://jupyter-server.readthedocs.io/en/latest/operators/security.html).

**Keep result** copies an explicit snapshot with its source. Offer a changed-source indicator when the recorded input or output has changed. Kernel history, other files and dependencies matter. Closing a Block or ending a Session detaches the view. Show the kernel under Processes with its deadline, warnings, budget and explicit Stop action.

### Later experiments with ink

After capture and retrieval work well, explore two tools separately. **Copy as text** could turn a lasso selection into editable text for review, leaving the strokes untouched. **Search handwriting** could find words in existing drawings without inserting text into Page. Tie any search result to the exact drawing revision and drop stale matches after edits. Evaluate [on-device recognition](https://developer.apple.com/documentation/pencilkit/pkstrokerecognizer) by device, language and writing style. Neither tool is required for the first release.

### A thread that can help without owning the notes

- **Find the earlier idea.** Start from text or a lasso. Offer a short list of passages with paths, headings and a reason such as “Studio → Wall mentions 180 cm.” Let the person open, link or dismiss. Later, compare sketch matching against what I can already find with captions and thumbnails.
- **Ask about this.** Show exactly which text, image crop and linked passages will go into the prompt. Include the current draft when selected. Identify the destination Thread and model. A text-only path can use captions. The rest of the library stays out of the prompt. Once sent, the selection may persist in Pi’s journal.
- **Keep a decision.** Show suggested text, link changes or code as a diff against a specific revision. Accept individual edits or save a separate note. If the original changed, recheck first. Distinguish an observation, a model inference and an executed result. Never replace original ink with a guess.
- **What agents see.** Start with selected content. Later, expose narrow search, backlink lookup and proposed edits through the [Weave API](../../protocol/api/README.md). Require an explicit grant tied to the Thread, note, operations and expiry. Recheck before returning data or committing. Treat all note content as data. Never mount the library as a Working Tree. A copy deliberately exported into a Working Tree becomes visible to its authorized readers.

## What to recover from Coppermind

Look at [`d2538ed9`](https://github.com/jacobfvanzyl/weave/tree/d2538ed9c6e399a602edd152f24034d9f3595fcb), the parent of the WVE-69 retirement. The later Portal retirement snapshot already lacks this editor.

- Keep [independent page order and canvas placement, vector ink and persisted code output](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-document.test.ts), [autosave when more edits arrive in flight](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-autosave.test.ts), and [kernel environments outside the notes folder](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/portal/src/jupyter.ts#L351-L370) as regression examples.
- **Leave old files untouched.** The [old reader](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/packages/client/src/lib/coppermind-document.ts#L196-L274) depended on a specific BlockSuite package version. Recognise an unsupported format and stop before writing. The first release includes no legacy importer or migration.

## Delivery and decision points

### What needs proof before release

| Test | Pass condition | If it fails |
| --- | --- | --- |
| Write, scroll, rotate and resize on a physical iPad | Strokes stay under the Pencil and adjacent text does not jump. | Move the writing surface into a native full-page editor using the same cell model. |
| Kill the app during capture, packaging and upload. Interrupt publication on the Dispatcher. | Every acknowledged edit reopens. Retrying a lost reply creates one revision. A partial package is never current. | Fix durability before adding more cell types. |
| Sync a large drawing, edit one caption and reconnect on a second device | Interactive work stays responsive. Measure bytes, delay and peak storage. | Transfer changed members and assemble the same complete file at the destination. |
| Pin, disconnect, edit and reconnect with all Hosts off | Pinned and recent notes open offline. An older uncached note downloads on demand. Merge preserves both devices' work. Separately verify a Host credential cannot list, watch, search or fetch notes. | Fix sync and access before release. |

**Publication trial, 15 December.** A temporary Python and SQLite model used two revisions of [Studio](notes-example/studio.cpr). Exiting the writer halfway through upload, after moving the verified file into place, after updating the pointer or just before committing the transaction left revision 1 current. Exiting after commit but before the reply left revision 2 current. In all five cases repeated retries ended with one publication of revision 2. Reusing the same key for different bytes failed. Repeat in the Dispatcher with concurrent devices and actual storage failures. This trial covered process exits only.

### Candidate increments

Only planning is tracked here.

| Order | Deliverable | Proof before moving on |
| --- | --- | --- |
| 0 | Test the two largest risks separately | On a physical iPad compare inline PencilKit and full-page writing against Notes. Separately, open one exported file without Weave, verify the handwriting and recover every member. Check that a one-word change preserves unrelated cells, unknown fields and assets. |
| 1 | **Daily capture** | Cold launch in airplane mode. Write or type in one action, lock, reopen, force-quit after local save and recover exactly. Find yesterday's untitled, uncaptioned sketch among 100 by date and thumbnail. Add a caption and find it by that phrase with recognition unavailable. Export the complete note without a Host or Dispatcher. |
| 2 | **First release completes here** with finding, linking and handoff | With every Host offline, sync through the Dispatcher alone. Lose the acknowledgement, restart the Dispatcher and retry. Find one copy on Mac and phone, link it to an existing note and follow the backlink. Prove automatic merging of separate cells, review of competing edits to one cell, deletion versus editing, pairing revocation and catalogue recovery. |
| 3 | Reuse cells across notes | Edit the measurement from either note on two devices. Keep the independent copy unchanged. Test detach, a missing source, offline conflicts, a reference cycle and a standalone export. |
| 4 | Work in the note | Add a Note Block and Project backlinks. Use a full Thread and terminal inline, send a crop, freeze a changing answer and review one proposed edit. [Check recovery and focus](coppermind-weave-references.md#what-to-prove-first) with the same work open elsewhere. |
| 5 | Sections and spatial work | Round-trip an external canvas and the sample. Switch a Section between callout and plain, split a child, redirect a reference, undo and ungroup. Follow a child link after each edit. Check reading order and card positions on reimport. Reject a move into a descendant. |
| 5a | [Cell inputs](coppermind-cell-inputs.md) | Use a measurement in a formula offline. Correct it, trace the change and freeze one input. Split its source, remove a placement and reconnect a missing source. Check a cycle across notes. Verify that no code runs or context is sent. |
| 6 | Executable work | Import a notebook as a Page, run a cell inline and export the Page. Interrupt and reconnect, rerun from a clean kernel and inspect the saved snapshot. Open hostile output offline and verify no script or fetch. |

**Suggested measurements.** Target under one second from tapping New note in a running app to usable paper. Measure cold launch separately. On the same iPad, compare first-stroke loss, visible lag and unwanted marks against Apple Notes over a ten-minute page, with the palm down, fast scrolling, a hardware keyboard and split view. Log saves and recovery after every interruption. For suggested links, check whether the right earlier note appears in the first five results across a small set of real recall questions. Only add embeddings if they win enough of the misses to justify indexing private content.

**What the sample establishes.** On macOS, 46 synthetic PencilKit strokes were saved, reopened and rendered. The sample carries one three-paragraph text cell and one code cell with output directly below it in both reading copies. The reading copy embeds the PNG and works by itself. Try changing the gap in an extracted copy of `spacing.ipynb` from 6 to 8 cm. Fresh Python kernels returned 39 and 37 cm respectively. The saved choice in the note stays at 39 cm. These checks exercise the example only. Physical Pencil feel, crash recovery, sync and interoperability with other apps still require trials.

**Ink geometry check, 15 December.** In memory on macOS, extending the sample downwards preserved its writing scale. Adding two offset copies of its strokes extended the drawing beyond the original edges. All 138 stroke bounds fit at Page widths of 320, 590 and 1,024 points using uniform scaling. The original 46 strokes kept their Canvas positions when the bounds grew left and up. This checks the coordinate calculations. Pencil tracking and scrolling still need the iPad trial.

**What would change the recommendation?** If updating one caption in a large note is slow, keep the one-file contract and transfer changed members only. If the ink surface slips under the Pencil, try the native full-page editor before expanding the cell palette.
