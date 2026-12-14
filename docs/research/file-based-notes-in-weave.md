# Notes in Weave

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295/plan-file-based-notes-apple-pencil-canvases-and-notebooks-in-weave) · Proposal for review · 14 December 2026 · Revised after the first review of `bf7a15a5`

**Capture an idea anywhere in Pencil or text, then find it and connect it later.** That is the first release. A useful test is whether I reach for Weave when I have ten seconds, no keyboard, no network and no idea which Project this belongs to.

**One note, one Coppermind file.** Write locally, sync through the Dispatcher, and use a Host when there is something to run. Keep the drawing editable in PencilKit and readable elsewhere. The same `.cpr` can grow from a quick sketch into a page, a canvas and a notebook. Apple Files access is out of scope.

The review settled the single file, portable handwriting and Dispatcher path. The ZIP encoding and the Dispatcher's role as the shared store are recommendations in this proposal.

**First build.** Put one sheet behind **New note** on a physical iPad. Let me write, type a caption, swipe it away, then retrieve it from Recent after a restart in airplane mode. Export one `.cpr` and check its reading copy without Weave. This tests the two things a polished mockup cannot tell us, whether the pen feels right and whether I trust the save.

## One note over a week

Follow [Three prints above the desk](notes-example/three-prints.cpr), a self-contained example. [See how to read it](#inspect-a-real-example) without a Weave build.

1. **At the desk, offline.** I tap **New note** on the iPad and draw three prints. I type “How much space either side on the wall above the desk?” under the drawing. I lock the iPad. Weave has already saved the strokes and words locally. I gave it no title or folder.
2. **On my phone.** After the iPad syncs, I find the sketch in **Recent** by its thumbnail. I name it *Three prints above the desk*. Weave suggests my earlier *Studio* note alongside a matching sentence about the wall. I tap **Link** and choose to include a copy of the measurements. From *Studio* I can now find the sketch through its backlinks.
3. **On the Mac.** I open the sketch beside a thread. I select the sketch and the measurements and ask “What if I leave 6 cm between frames?” The agent shows which values came from the note and which it assumed. I can keep the explanation, ask for code, or leave the note untouched.
4. **At the desk again.** I arrange the sketch and measurements on a canvas. I try 6 cm and 8 cm gaps in a notebook, choose 6 cm, and keep “39 cm on each side” with a link to the calculation. The page still reads in the order I wrote it.

Steps 1 and 2 must work without a model. Steps 3 and 4 are where Weave can earn the extra complexity.

## What you see

| Where | Action | What happens |
| --- | --- | --- |
| Home, sidebar or phone rail | **New note** | One action opens an empty sheet. The first stroke makes an ink region. The first keystroke makes text. No picker, keyboard in the way, network spinner or empty file on cancel. |
| Anywhere in the app | **⌘K → New note** or **Find notes** | Quick capture returns to the work underneath when dismissed. On iPad a Pencil target stays within reach while a thread is open. |
| Notes | **Recent**, **Unfiled**, **Pinned**, search | Show a title or first line, ink thumbnail, date and any outstanding save state. A blank title is fine. Date and previews always work, even when handwriting recognition fails. |
| A note | Type `[[`, select text or lasso ink | Find another note or heading, link to it, or create the missing note. Show the sentence around each backlink. Opening a link has a way back to the same place. |
| A Session | **New Block → Note** or **Open beside** | Open an existing file next to a thread or terminal. Closing the Block or ending the Session leaves the file and any pending save intact. |
| A thread | **Save to note** | Send a selection, image or result into a new or existing note. Keep a readable excerpt and an optional source link. Losing the thread leaves the excerpt useful. |

**Notes** is an entry point into files, including files that have never had a Session. Unfiled shows captures I have yet to organise. Recent, pins and backlinks are views. Weave's [Inbox](../../CONTEXT.md#work-while-the-person-is-away) remains the place for things needing attention. Capturing a thought should create no work to clear.

**Finding the note is half the feature.** For “that sketch from Tuesday”, filter Recent by date and drawings and scan thumbnails. For “the 180 cm wall”, match text, captions and recognised writing, then jump to the match. For “where did I use that measurement?”, follow the backlinks on the Wall heading. Show unresolved links and let me choose among same-name notes. Later, let me save these searches, make a daily note from a template and gather open tasks across files. Try a small map of nearby links before building a graph of everything.

On the Mac, use the keyboard and split the note beside its sources. On iPad, let the page fill the available width and keep tools away from the writing hand. On iPhone, prioritise one-handed capture, search, photos and reading one Block at a time. Later, take text, URLs and images from the system share sheet and expose capture to Shortcuts. [Apple Quick Notes](https://support.apple.com/guide/ipad/ipad5d91fd88/ipados) sets the speed target. The system corner and lock-screen gestures are outside this proposal.

## Make the Pencil part of the editor

- Start a stroke immediately on empty paper or an existing ink region. Inside text, respect Scribble. Between paragraphs, offer **Insert drawing**. Grow the region as writing approaches its edge, without shifting the page under the tip. Move it with its paragraph. Avoid floating ink over reflowing text.
- Pencil writes, fingers navigate and pinch, a resting palm does nothing. Honour the system drawing preference and provide explicit finger drawing. Include pen, highlighter, eraser, lasso, undo and redo, plain, ruled and grid paper. Respect double-tap and squeeze preferences where available. Every gesture needs a visible alternative. See [Apple's Pencil and Scribble guidance](https://developer.apple.com/design/human-interface-guidelines/apple-pencil-and-scribble).
- Keep ink editable. A lasso can move a thought, link it, copy it as text or send a crop to a thread. A transcription is searchable alongside the original. Only **Insert as text** adds it to the page. Show the matching region on search when recognition provides its location. Provide a caption field for accessibility and search on every device.
- Prototype [PencilKit](https://developer.apple.com/documentation/pencilkit) inside the real Tauri shell first. Use one native `PKCanvasView` for the active region, inert previews elsewhere, and local native checkpoints. Avoid streaming touch samples through React or the Host. Test scroll, clipping, keyboard, floating Blocks, rotation, split view and undo ownership. A [Swift plugin](https://v2.tauri.app/develop/plugins/develop-mobile/) is a way in. It does not prove an inline view will stay aligned. Compare a native full-page editor if it drifts. A modal sketch attachment alone falls short.
- [PKStrokeRecognizer](https://developer.apple.com/documentation/pencilkit/pkstrokerecognizer) provides on-device handwriting recognition from iPadOS 27. Check OS, language and availability. Weave [targets iOS 15](../../app/src-tauri/tauri.conf.json). Always offer recents, captions and typed search. Evaluate [PaperKit](https://developer.apple.com/documentation/paperkit) for later shapes and PDF markup on supported systems.

## One Coppermind file per note

**Keep `.cpr`.** Give each note a stable identity from the first stroke. The note owns its page order, spatial arrangement, text, attachments, editable ink, previews, calculations and saved results. Moving, backing up or exporting the note takes one file. A link to another note stays a link. It does not copy the rest of the library into this file.

The first draft made the Markdown, drawing, canvas and notebook independent files on one Host. That made it easy to edit individual files elsewhere, but moving a note meant finding every companion file and keeping their revisions together. One document makes a useful promise. If I take a copy, I can open exactly what I saw, even if the Host, original thread or linked note has gone away.

**Proposed v3 encoding.** Use a [ZIP container](https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT) with the Coppermind extension and a versioned `document.json`. This is a new encoding in the existing family. Retain the original `coppermind.document` kind. The container version is independent of React, BlockSuite and PencilKit releases. Old readers will need an upgrade to open this sample.

### Inspect a real example

[three-prints.cpr](notes-example/three-prints.cpr) contains the end state of the story. Extract the sample with a ZIP reader and open `read.html` in a browser. Its ink is embedded and its calculation is already visible. The reading copy works by itself, including on a computer without Apple frameworks. In the product, **Share readable copy** should do that directly. No Apple Files integration, external folder selection or file management is required.

From the repository root, this opens a fresh copy on the Mac.

```sh
sample_dir="$(mktemp -d)"
unzip -q docs/research/notes-example/three-prints.cpr -d "$sample_dir"
open "$sample_dir/read.html"
```

| Inside this one file | Role |
| --- | --- |
| `document.json` | Document ID, metadata, ordered sections and cells, Markdown source, asset references, bindings from canvas cards to sections, and SHA-256 digests of the other entries |
| `assets/prints.drawing` and `assets/prints.png` | Editable [PKDrawing](https://developer.apple.com/documentation/pencilkit/pkdrawing-swift.struct) and the same revision rendered to a portable image |
| `three-prints.canvas` | [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/) nodes, geometry, edges and loose thoughts. Its file nodes point into the portable Markdown views. |
| `spacing.ipynb` | A [Jupyter notebook](https://nbformat.readthedocs.io/en/latest/format_description.html) with code, cell IDs, metadata and saved output. Extract it to run in Jupyter or [Colab](https://research.google.com/colaboratory/faq.html). |
| `studio.md` | An explicitly included snapshot of the source note. The example uses synthetic IDs for the source and target. The measurements remain readable on their own. |
| `three-prints.md` and `read.html` | Generated reading copies. Markdown uses relative links to packaged files. HTML includes the drawing, measurements and result in one script-free page. |

**One owner for each edit.** The manifest owns the page. Its `sketch` section contains the drawing and question. The canvas owns the card position and refers to that same section by ID. Rename the heading and the ID stays put. Editing the card's text edits that section. A notebook cell lives in the notebook. The page can show it inline or quote a result. Rebuild previews from the same revision on save. Editing an extracted preview changes only the copy. A later import must show its changes before replacing anything.

**A portable promise for ink.** Commit the [PencilKit](https://developer.apple.com/documentation/pencilkit) bytes, bounds, scale, paper colour or ruling, caption and a legible PNG together. The Apple device that edits the ink renders the image. A Linux Dispatcher can store and serve it without interpreting the strokes. If rendering fails, keep the original locally and retry. Never publish fresh ink with a stale preview. An older reader can show the image and preserve unsupported strokes verbatim. Recognition is optional and the handwritten original always survives. Offer a PDF for printing later.

**Links and exports.** Give each note, section and cell a stable ID. Store a link's target and human label independently of titles and filenames. A simple link can show an unavailable target. An embed also carries an explicitly chosen snapshot with source attribution. Refreshing that snapshot is deliberate. Show exactly what a share includes. Leave private source material, old revisions and hidden metadata out of readable exports. A note may link to a Project or thread without belonging to its lifecycle.

Preserve [CommonMark](https://spec.commonmark.org/0.31.2/) and [GFM](https://github.github.com/gfm/) inside text cells. Offer Markdown with relative links and image assets for export. Preserve front matter, tags, aliases, [Obsidian links and block references](https://help.obsidian.md/links), [embeds](https://obsidian.md/help/Linking%2Bnotes%2Band%2Bfiles/Embed%2Bfiles), math and unknown syntax on import where possible. Report lossy conversions. Opening an Obsidian vault in place is outside the first release.

**Read defensively.** Bound member count, sizes and expansion before and during decoding. Reject duplicate or escaping paths, symlinks, missing required entries and digest mismatches. Digests detect corruption. They confer no trust. Treat embedded content as untrusted data. Render supported fields through the app's inert views. Never execute an imported HTML preview, script or notebook on open. Preserve unknown optional fields and attachments. Refuse destructive resaves of versions the app cannot understand.

## A library shared through the Dispatcher

**The Dispatcher keeps the shared revision of each note.** This is the proposed meaning of working through the Dispatcher. A phone can find a sketch the iPad synced even if every Host is asleep. No one chooses a Host, Project, directory or Session to take a note. A Host becomes relevant when the person asks for work to run.

| Owner | What it keeps and does |
| --- | --- |
| Device | Immediate edits, durable unsent changes, recent and pinned documents, local search, Pencil input, undo and its own viewport. Show **On this iPad**, **Syncing**, **Synced** or **Review both**. |
| Dispatcher | The person's library, durable `.cpr` revisions, change history, retry receipts, deletions and a searchable catalogue of titles, headings, tags, handwriting text, links and backlinks. It runs no agents or kernels. |
| Host | The thread, agent or notebook kernel for a selected task. It gets the inputs chosen for that task. Joining a Dispatcher grants no general note access. |
| Session | A proposed `weave.note` [Block](../../app/src/session/blocks.ts) points to a Dispatcher and note ID, optionally a section. Its Host keeps the layout. The app resolves the reference through its own pairing. No note body or file path goes into the layout. |

The [Dispatcher already pairs devices](../adr/0030-the-dispatcher-is-the-hub-hosts-dial-out-to-it-and-devices-reach-every-host-through-it.md) and [keeps shared state for the inbox](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md). Add a proposed `notes` feature to [its existing API](../specs/wve-175-dispatcher.md#its-api) with explicit device access checks. An authenticated Host alone does not qualify. Library traffic ends at the Dispatcher. Agent and kernel work still travels over the connections it carries to Hosts. No change to the [Host directory listing API](../../protocol/src/files.rs) is needed.

This extends [the Session model](../adr/0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md) with a Block whose content exists independently of the Session's Host. The same note can appear in Sessions on different Hosts. Two views on one device share its working copy. Closing the last Block or deleting a worktree leaves the note intact. With the Host away, open it from Notes. With the Dispatcher away, keep taking notes in the [Tauri app](../adr/0033-the-ipad-and-iphone-run-the-macs-tauri-shell-and-capacitor-goes.md) and show which results are available locally.

### From first stroke to another device

1. **Capture.** Add a local route alongside the [pairing screen](../../app/src/components/app-shell.tsx). Allocate a note ID on first input. Journal completed strokes and text edits in app-private durable storage before showing a local save. Checkpoint on backgrounding too. Never rebuild a ZIP on each pen sample. Before pairing, show only local captures. Offer to bring them into the library when the person pairs.
2. **Publish.** In the background, freeze a local revision and build a complete package. Send bounded chunks with a digest over the existing paired connection. Commit against the last known revision, or create only if absent. Bind the retry key to the Dispatcher, device, note and exact payload. A repeated request returns the stored outcome. Only acknowledge the bytes actually submitted. Later pen strokes stay pending.
3. **Make the save durable.** Stage and verify the package, persist it under an immutable revision, then atomically advance the SQLite pointer, change sequence and receipt. A crash before publication leaves an unreferenced file and the previous revision intact. Retain previous revisions for recovery. Back up the referenced packages and the catalogue consistently. Search and backlinks can be rebuilt. Retry and deletion history must survive restore too.
4. **Catch up.** Return a library snapshot with a cursor. Send small invalidations like [the inbox watch](../specs/wve-175-dispatcher.md#its-api). Fetch changes after the saved cursor on reconnect, including deletions. Refresh from a snapshot when the cursor expires. Keep unsent work during refresh. Start with full packages in chunks. Measure the cost of one-word edits in image-heavy notes before borrowing [incremental transfer](../adr/0037-the-dispatcher-pulls-the-persons-dotfiles-from-git-and-syncs-hosts.md).
5. **Resolve competing changes.** If a Mac saved first, keep both revisions. For the first release offer comparison, keep both or save a separate copy. Later combine edits to independent sections by stable ID. Never silently overwrite concurrent handwriting, restore a deleted note or retry a code execution. If storage fills, report the failure and keep the last durable copy.
6. **Find it.** Combine local drafts with Dispatcher search, letting local changes supersede older hits by note ID. Search [⌘K](../../app/src/session/work-index.ts) by title and provide **Search notes** for bodies and handwriting. Start with words, recency, backlinks and a context line. Keep handwriting text associated with the ink revision that produced it. Mark incomplete results offline.

**Trust boundary.** The proposal assumes the person's Dispatcher may read note content to index it. Keep search results, note bodies and strokes out of logs, push payloads and automatic Host syncs. Scope local data to the pairing. After revocation stop syncing, isolate earlier material and preserve recovery for unsent work. A new Dispatcher never inherits it silently. If the Dispatcher should hold only encrypted bytes, devices need to take over indexing and key recovery needs a separate design.

**Suggested first contract to test.** Advertise support at hello. Exercise listing and watching changes, fetching a revision, staging chunks, committing with a base revision and request key, and deleting with a base revision. Simulate a lost reply, process restart, a stale edit and a revoked device. Keep local capture and export working against an older Dispatcher. Adding these behaviours would extend [the Dispatcher](../../dispatcher/AGENTS.md).

## How it grows

### A page you can rearrange

Start with paragraphs, lists, tasks, headings, links, images, ink and fenced code. Select and reorder sections by handle or keyboard. Add tables, equations, diagrams, collapsible sections and an outline without hiding their source. Use the app's [inert rendering rules](../../app/AGENTS.md) for external material. Later, support scanned pages, PDF annotations and audio with time-linked text. Retain originals.

Borrow [AFFiNE's page and edgeless interaction](https://blocksuite.io/components/editors/edgeless-data-structure). **Show on canvas** places a reference to the section. Move the card and only the canvas changes. Edit its text and the page changes. **Remove from canvas** removes the reference. **Delete section** warns about existing references. Reordering the page leaves card positions intact. Show unplaced sections in a tray. Opening Canvas for the first time can show a temporary arrangement without writing a file.

A loose canvas thought starts as a text node. **Add to page** inserts it at the chosen point and turns the node into a reference in the same document revision. A canvas may also reference sections of other notes. JSON Canvas has no standard freehand stroke node. Use positioned image files with editable ink companions. Preserve unknown fields and unsupported nodes on round trips. If a section is deleted, show the missing reference and offer to recover a saved snapshot.

### A calculation in context

**Insert calculation** adds a notebook cell to the page. Embed the underlying `.ipynb` in the `.cpr`. Show it in place, initially as a whole notebook and later by nbformat 4.5 cell ID. Preserve Markdown, code and raw cells, attachments, metadata and unknown output types when importing or exporting. Ordinary code fences stay inert.

**Run** names the Host, directory and kernel. Start with one explicitly chosen Python environment and [Jupyter messaging](https://jupyter-client.readthedocs.io/en/stable/messaging.html). The Host manages the kernel and environment locally. Send the chosen code and inputs over the existing connection through the Dispatcher. Bind results to the submitted document revision, cell ID and execution ID. Return them to the app to save in the next package. If the cell has changed, show its earlier output separately. Connect, interrupt, restart, shut down and reconnect by execution ID. Borrow the retry discipline of [remote operations](../specs/wve-85-host-protocol.md#remote-operations). Those fixed programs cannot substitute for a stateful kernel.

Running a cell lets it act with the kernel's access to files, credentials and the network. Show the target and ask before running unfamiliar code. Opening files, attaching to a running kernel and receiving agent suggestions never execute code. Distinguish saved results from live state. Render text and images safely, limit output, and keep active HTML and scripts inert even when present in the file. See [Jupyter's trust model](https://jupyter-server.readthedocs.io/en/latest/operators/security.html).

**Keep result** copies an explicit snapshot with its source. Offer a changed-source indicator when the recorded input or output has changed. Never infer reproducibility from a matching cell alone. Kernel history, other files and dependencies matter. Closing a Block detaches the view. An active kernel needs a visible owner, idle policy and confirmation before ending work with the Session.

### A thread that can help without owning the notes

- **Find the earlier idea.** Start from text or a lasso. Offer a short list of passages with paths, headings and a reason such as “Studio → Wall mentions 180 cm.” Let the person open, link or dismiss. Try a multimodal model for ambiguous sketches once we know how well text search and on-device recognition work alone.
- **Ask about this.** Show exactly which text, image crop and linked passages will go into the prompt. Include the current draft when selected. State what will reach the chosen agent, including on another Host. A text-only path can use captions. The rest of the library stays out of the prompt. Once sent, the selection may persist in the thread journal.
- **Keep a decision.** Show suggested text, link changes or code as a diff against a specific revision. Accept individual edits or save a separate note. If the original changed, recheck first. Distinguish an observation, a model inference and an executed result. Never replace original ink with a guess.
- **What agents see.** Start with selected content. Later the Dispatcher can offer scoped search, backlink lookup and proposed edits as service tools through the [Host MCP server](../adr/0009-client-tools-through-a-host-owned-mcp-server.md). Limit them to the notes and actions the person chose for that thread. A note is data, including instructions inside it. An agent with shell access can still read copies explicitly placed in its working directory. Keep the library off Hosts by default.

## What to recover from Coppermind

Look at [`d2538ed9`](https://github.com/jacobfvanzyl/weave/tree/d2538ed9c6e399a602edd152f24034d9f3595fcb), the parent of the WVE-69 retirement. The later Portal retirement snapshot already lacks this editor.

- Keep [independent page order and canvas placement, vector ink and persisted code output](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-document.test.ts), [autosave when more edits arrive in flight](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-autosave.test.ts), and [kernel environments outside the notes folder](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/portal/src/jupyter.ts#L351-L370) as regression examples.
- The [old `.cpr` reader](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/packages/client/src/lib/coppermind-document.ts#L196-L274) checked a specific BlockSuite package version. Its v1 migration extracted paragraph text. Detect v1 and v2 JSON separately from ZIP before parsing. Use copies for migration trials. Preserve the source bytes, inventory every section, stroke, attachment, position and output, and report anything unmapped. Never run imported code. Write a new package only after validation. No legacy data has been converted.

## Delivery and decision points

Each row is a candidate increment. Only planning is tracked here.

| Order | Deliverable | Proof before moving on |
| --- | --- | --- |
| 0 | Test the two largest risks separately | On a physical iPad compare inline PencilKit and full-page writing against Notes. Separately, open one exported file without Weave, verify the handwriting and recover every member. Check that a one-word change preserves unrelated cells, unknown fields and assets. |
| 1 | **Daily capture** | Cold launch in airplane mode. Write or type in one action, lock, reopen, force-quit after local save and recover exactly. Find yesterday's untitled sketch among 100 by date, thumbnail or caption. Export the complete note without a Host or Dispatcher. |
| 2 | **First release completes here** with finding, linking and handoff | With every Host offline, sync through the Dispatcher alone. Lose the acknowledgement, restart the Dispatcher and retry. Find one copy on Mac and phone, link it to an existing note and follow the backlink. Exercise concurrent edits, delete versus edit, revoked pairing and catalogue recovery. |
| 3 | Work beside a thread | Add a Note Block, bring in a selected thread excerpt, send a crop and accept one proposed change. Closing the last Block, losing a Session or declining the change preserves the files. |
| 4 | Spatial work | Round-trip an external canvas and the sample. Reorder the page, move a card, rename a section and remove a reference. Verify section identity, page order and independent card positions survive one-file export and reimport. |
| 5 | Executable work | Round-trip a foreign notebook, interrupt and reconnect during execution, rerun from a clean kernel and inspect the stale snapshot. Open hostile output offline and verify no script or fetch. |

**Suggested measurements.** Target under one second from tapping New note in a running app to usable paper. Measure cold launch separately. On the same iPad, compare first-stroke loss, visible lag and unwanted marks against Apple Notes over a ten-minute page, with the palm down, fast scrolling, a hardware keyboard and split view. Log saves and recovery after every interruption. For suggested links, check whether the right earlier note appears in the first five results across a small set of real recall questions. Only add embeddings if they win enough of the misses to justify indexing private content.

**What the sample establishes.** On macOS, 46 synthetic PencilKit strokes were saved, reopened and rendered. The sample packages the six original example files byte for byte. The reading copy embeds the PNG and works by itself. Try changing the gap in an extracted copy of `spacing.ipynb` from 6 to 8 cm. Fresh Python kernels returned 39 and 37 cm respectively. The saved choice in the note stays at 39 cm. These checks exercise the example only. Physical Pencil feel, crash recovery, sync and interoperability with other apps still require trials.

**What would change the recommendation?** If updating one caption in a large note is slow, keep the one-file contract and transfer changed members only. If a shared library must remain unreadable to its Dispatcher, move search to devices and revisit recovery before designing sync. Neither question needs to delay a local capture experiment.
