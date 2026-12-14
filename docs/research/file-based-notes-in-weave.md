# Notes in Weave

[WVE-295](https://linear.app/jacobfvanzyl/issue/WVE-295/plan-file-based-notes-apple-pencil-canvases-and-notebooks-in-weave) · Proposal for review · 14 December 2026 · Weave at `7233971a`

**Capture an idea anywhere in Pencil or text, then find it and connect it later.** That is the first release. A useful test is whether I reach for Weave when I have ten seconds, no keyboard, no network and no idea which Project this belongs to.

The longer-term bet is that the scrap I wrote down can become the place where I work out the answer. I can put it next to a thread, spread its sections out on a canvas, run a calculation and take the result back into the note. I should never have to migrate it into a different kind of document to get started.

**First build.** Put one sheet behind **New note** on a physical iPad. Let me write, type a caption, swipe it away, then retrieve it from Recent after a restart in airplane mode. Export the Markdown, editable drawing and preview together. This tests the two things a polished mockup cannot tell us, whether the pen feels right and whether I trust the save.

## One note over a week

![Three prints sketched between the ends of a 180 cm wall](notes-example/assets/prints.png)

1. **At the desk, offline.** I tap **New note** on the iPad and draw three prints. I type “How much space either side on the wall above the desk?” under the drawing. I lock the iPad. Weave has already saved the strokes and words locally. I gave it no title or folder.
2. **On my phone.** After the iPad syncs, I find the sketch in **Recent** by its thumbnail. I name it *Three prints above the desk*. Weave suggests my earlier *Studio* note alongside a matching sentence about the wall. I tap **Link**. From *Studio* I can now find the sketch through its backlinks.
3. **On the Mac.** I open the sketch beside a thread. I select the sketch and the measurements and ask “What if I leave 6 cm between frames?” The agent shows which values came from the note and which it assumed. I can keep the explanation, ask for code, or leave the note untouched.
4. **At the desk again.** I arrange the sketch and measurements on a canvas. I try 6 cm and 8 cm gaps in a notebook, choose 6 cm, and keep “39 cm on each side” with a link to the calculation. The page still reads in the order I wrote it.

Steps 1 and 2 must work without a model. Steps 3 and 4 are where Weave can earn the extra complexity.

**Try the files.** Copy [notes-example](notes-example/) as a folder and open [three-prints.md](notes-example/three-prints.md) in a Markdown viewer. Use that folder as the vault root for [three-prints.canvas](notes-example/three-prints.canvas). In a copy of [spacing.ipynb](notes-example/spacing.ipynb), change `gap` from 6 to 8 and run the cell. The answer becomes 37 cm. The sentence on the page is a record of the earlier choice and should stay at 39 cm. The sample contains the end state, including later features.

## What you see

| Where | Action | What happens |
| --- | --- | --- |
| Home, sidebar or phone rail | **New note** | One action opens an empty sheet. The first stroke makes an ink region. The first keystroke makes text. No picker, keyboard in the way, network spinner or empty file on cancel. |
| Anywhere in the app | **⌘K → New note** or **Find notes** | Quick capture returns to the work underneath when dismissed. On iPad a Pencil target stays within reach while a thread is open. |
| Notes | **Recent**, **Unfiled**, **Pinned**, search | Show a title or first line, ink thumbnail, date and any outstanding save state. A blank title is fine. Date and previews always work, even when handwriting recognition fails. |
| A note | Type `[[`, select text or lasso ink | Find another note or heading, link to it, or create the missing note. Show the sentence around each backlink. Opening a link has a way back to the same place. |
| A Session | **New Block → Note** or **Open beside** | Open an existing file next to a thread or terminal. Closing the Block or ending the Session leaves the file and any pending save intact. |
| A thread | **Save to note** | Send a selection, image or result into a new or existing note. Keep a readable excerpt and an optional source link. Losing the thread leaves the excerpt useful. |

**Notes** is an entry point into files, including files that have never had a Session. Unfiled is a real capture folder. Recent, pins and backlinks are views. Weave's [Inbox](../../CONTEXT.md#work-while-the-person-is-away) remains the place for things needing attention. Capturing a thought should create no work to clear.

**Finding the note is half the feature.** For “that sketch from Tuesday”, filter Recent by date and drawings and scan thumbnails. For “the 180 cm wall”, match text, captions and recognised writing, then jump to the match. For “where did I use that measurement?”, follow the backlinks on the Wall heading. Show unresolved links and let me choose among same-name notes. Later, let me save these searches, make a daily note from a template and gather open tasks across files. Try a small map of nearby links before building a graph of everything.

On the Mac, use the keyboard and split the note beside its sources. On iPad, let the page fill the available width and keep tools away from the writing hand. On iPhone, prioritise one-handed capture, search, photos and reading one Block at a time. Later, take text, URLs and images from the system share sheet and expose capture to Shortcuts. [Apple Quick Notes](https://support.apple.com/guide/ipad/ipad5d91fd88/ipados) sets the speed target. The system corner and lock-screen gestures are outside this proposal.

## Make the Pencil part of the editor

- Start a stroke immediately on empty paper or an existing ink region. Inside text, respect Scribble. Between paragraphs, offer **Insert drawing**. Grow the region as writing approaches its edge, without shifting the page under the tip. Move it with its paragraph. Avoid floating ink over reflowing text.
- Pencil writes, fingers navigate and pinch, a resting palm does nothing. Honour the system drawing preference and provide explicit finger drawing. Include pen, highlighter, eraser, lasso, undo and redo, plain, ruled and grid paper. Respect double-tap and squeeze preferences where available. Every gesture needs a visible alternative. See [Apple's Pencil and Scribble guidance](https://developer.apple.com/design/human-interface-guidelines/apple-pencil-and-scribble).
- Keep ink editable. A lasso can move a thought, link it, copy it as text or send a crop to a thread. A transcription is searchable alongside the original. Only **Insert as text** adds it to the page. Show the matching region on search when recognition provides its location. Provide a caption field for accessibility and search on every device.
- Prototype [PencilKit](https://developer.apple.com/documentation/pencilkit) inside the real Tauri shell first. Use one native `PKCanvasView` for the active region, inert previews elsewhere, and local native checkpoints. Avoid streaming touch samples through React or the Host. Test scroll, clipping, keyboard, floating Blocks, rotation, split view and undo ownership. A [Swift plugin](https://v2.tauri.app/develop/plugins/develop-mobile/) is a way in. It does not prove an inline view will stay aligned. Compare a native full-page editor if it drifts. A modal sketch attachment alone falls short.
- [PKStrokeRecognizer](https://developer.apple.com/documentation/pencilkit/pkstrokerecognizer) provides on-device handwriting recognition from iPadOS 27. Check OS, language and availability. Weave [targets iOS 15](../../app/src-tauri/tauri.conf.json). Always offer recents, captions and typed search. Evaluate [PaperKit](https://developer.apple.com/documentation/paperkit) for later shapes and PDF markup on supported systems.

## What goes on disk

The smallest note is a single UTF-8 Markdown file. Opening an existing folder requires no conversion. The example uses six files to show the richer case.

| File | What owns the content | What another tool gets |
| --- | --- | --- |
| [three-prints.md](notes-example/three-prints.md), [studio.md](notes-example/studio.md) | Prose, headings, tasks, links, captions and the chosen result | Readable text, relative links and an ordinary image |
| [assets/prints.drawing](notes-example/assets/prints.drawing) | The original [PKDrawing data](https://developer.apple.com/documentation/pencilkit/pkdrawing-swift.struct) | Editable with compatible Apple APIs. The suffix is a proposed naming convention. |
| [assets/prints.png](notes-example/assets/prints.png) | Preview rendered from the drawing with the same base name | Readable on Linux and in a plain Markdown viewer |
| [three-prints.canvas](notes-example/three-prints.canvas) | Placement, connections and canvas-only thoughts | [JSON Canvas 1.0](https://jsoncanvas.org/spec/1.0/) file nodes reference page sections by path and `subpath`. |
| [spacing.ipynb](notes-example/spacing.ipynb) | Code, notebook narrative, cell IDs, execution counts and saved output | A real [Jupyter notebook](https://nbformat.readthedocs.io/en/latest/format_description.html) in [Colab's file format](https://research.google.com/colaboratory/faq.html). Upload sibling files separately where needed. |

**Text.** Start from [CommonMark](https://spec.commonmark.org/0.31.2/) with [GFM](https://github.github.com/gfm/) tables, task lists and strikethrough. Read and preserve YAML front matter, tags, aliases, [Obsidian links and block references](https://help.obsidian.md/links), [embeds](https://obsidian.md/help/Linking%2Bnotes%2Band%2Bfiles/Embed%2Bfiles), math and unknown extensions. These conventions have different support across readers. Default to encoded relative Markdown links and respect an existing vault's style. Support source editing. Structured edits should patch only the affected source ranges. Leave unrecognised syntax intact and fall back to source when unsure. Never rewrite a folder on open.

**Identity.** Give a capture a stable local operation ID and a filename such as `Unfiled/2026-12-14 0842-c81a92.md`. Create it exclusively and retry on name collisions. Keep human links readable. Default to a path and heading. Offer an explicit Obsidian `^id` when a paragraph needs a durable target. Avoid inserting IDs throughout existing notes. On rename, preview affected links, embeds and canvas references. Repair unambiguous references with version checks. Surface ambiguous headings, broken paths and interrupted moves for review.

**Ink.** A matching native original makes an image editable. Keep the preview if the original is missing or too new. Keep both if the preview was edited externally. Use unique stems per drawing revision so a note can refer to the old pair until a new pair is complete. Test background, scale and clipping, including empty margins. The example uses fixed bounds. Production needs a documented rule for deriving paper bounds or storing non-default paper settings. [InkML](https://www.w3.org/TR/InkML/) is worth testing for stroke interchange. A portable image cannot preserve Apple tool behaviour. Offer PNG and PDF export and test editable interchange before promising it.

## Fit with the current app

Use **one default personal folder on one chosen Host** for the first release. A directory can already be a [Project location](../adr/0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md). Point it at an existing vault or an ordinary directory. Keep the personal folder outside a disposable worktree. Later, opt additional Project folders in individually. Never assume two checkouts of a Project are the same notes folder.

| Owner | Proposed responsibility |
| --- | --- |
| Device | Immediate edits, recoverable pending files, recent and pinned copies, search while offline, Pencil, scroll, selection and zoom. A local edit is authoritative until acknowledged. |
| Host | The shared files, checks against external edits, change notifications, a rebuildable search and backlink index, and eventually kernels. A Linux Host can store the ink without decoding it. |
| Dispatcher | Reuse routing, pairing and existing Project records. Keep note bodies, search hits and pen strokes out of its own records. |
| Session | A proposed `weave.note` [Block](../../app/src/session/blocks.ts) names a folder and relative path on its Host. The shared layout contains no text or ink. Two views of a note use the same working copy. |

Keep the [one Tauri shell](../adr/0033-the-ipad-and-iphone-run-the-macs-tauri-shell-and-capacitor-goes.md) and [app-first direction](../adr/0039-weave-returns-to-its-own-apps-and-re-freezes-the-tui.md). Quick capture is a device action. It never creates a Session, starts an agent or asks which computer to use. A note from another Host can open in its own location, or supply a selected excerpt to the current thread. Cross-Host Blocks and multi-Host replication can wait.

### From first stroke to another device

1. **Capture locally.** Add a local route alongside the [pairing screen](../../app/src/components/app-shell.tsx). Before pairing, show only local captures. Store recoverable files in app-private durable storage outside web-view state and purgeable caches. Checkpoint the completed stroke or text edit locally, then show **On this iPad**. Flush on backgrounding too. A storage failure must be visible with a way to export. Never report a save before it succeeds.
2. **Choose a destination once.** A paired device can use its approved folder automatically. Offer to file earlier local captures there explicitly. Bind pending writes and cached files to the pairing, Host and folder. On revocation stop sending, isolate prior content, and provide recovery for unsent work. A new pairing never inherits it silently.
3. **Publish.** Send bounded, verified assets first and publish the referring Markdown last. Persist a retry key, the original file version and the exact submitted bytes. Use create-if-absent for new files and conditional replacement for edits. A lost acknowledgement must return the same result on retry. Only mark the submitted revision **Synced**. Later strokes stay pending. Resume when foregrounded and connected. A second device cannot see a local-only capture yet.
4. **Reconcile.** On reconnect, rescan missed changes and check content versions, including external edits and deletes. Merge disjoint text changes against the saved base. On overlap show **Review both** with both versions recoverable. Keep both drawings on ink conflicts. Never resurrect a deleted file by accident or replay a notebook run. Manual moves and simultaneous external writers need explicit race tests. A rename alone provides no protection against stale writes.
5. **Find it.** Combine device-local results with connected Host results and deduplicate acknowledged captures. Index titles, words, headings, tags, captions, links and available handwriting text. Scope [⌘K](../../app/src/session/work-index.ts) to note titles and an explicit **Search notes** action for bodies. Mark partial offline results. Start with exact matches, backlinks, recency and a short context line. Rebuild from the folder without requiring a database backup.

[The current Host file API](../../protocol/src/files.rs) lists names and kinds only. Keep that guarantee. Prove a separate, advertised, folder-scoped capability for listing changes, reading revisions, staging assets and committing a version. Resolve paths inside the approved root, including symlinks. Refuse traversal, writes outside the root and unbounded payloads. Use the existing Host connection through the Dispatcher and the local socket for the Mac's own Host. No new listener. Without the capability keep local capture and export available. No CLI commands are required to write a note.

## How it grows

### A page you can rearrange

Start with paragraphs, lists, tasks, headings, links, images, ink and fenced code. Select and reorder sections by handle or keyboard. Add tables, equations, diagrams, collapsible sections and an outline without hiding their source. Use the app's [inert rendering rules](../../app/AGENTS.md) for external material. Later, support scanned pages, PDF annotations and audio with time-linked text. Retain originals.

Borrow [AFFiNE's page and edgeless interaction](https://blocksuite.io/components/editors/edgeless-data-structure). **Show on canvas** places a reference to the section. Move the card and only the canvas changes. Edit its text and the page changes. **Remove from canvas** removes the reference. **Delete section** warns about existing references. Reordering the page leaves card positions intact. Show unplaced sections in a tray. Opening Canvas for the first time can show a temporary arrangement without writing a file.

A loose canvas thought starts as a text node. **Add to page** inserts it at the chosen point and turns the node into a reference, with recovery if one write fails. An existing canvas may combine many files. JSON Canvas has no standard freehand stroke node. Use positioned image files with editable ink companions. Preserve unknown fields and unsupported nodes on round trips. Show a broken reference if a heading disappears.

### A calculation in context

**Insert calculation** creates or links an ordinary `.ipynb`. Expand the link in place to show its cells with the page around them. Start with the whole notebook. A later cell-specific view can use a notebook path and nbformat 4.5 cell ID, with a whole-file fallback. Ordinary Markdown code fences stay inert. A standalone notebook opens directly and retains Markdown, code and raw cells, attachments, metadata and unknown outputs.

**Run** names the Host, directory and kernel. Start with one explicitly chosen Python environment and [Jupyter messaging](https://jupyter-client.readthedocs.io/en/stable/messaging.html). Keep the environment outside the folder. The Host manages the kernel locally. Only the existing Weave connection carries requests and results to the iPad. Connect, interrupt, restart, shut down and reconnect by execution ID. Borrow the retry discipline of [remote operations](../specs/wve-85-host-protocol.md#remote-operations). Those fixed programs cannot substitute for a stateful kernel.

Running a cell lets it act with the kernel's access to files, credentials and the network. Show the target and ask before running unfamiliar code. Opening files, attaching to a running kernel and receiving agent suggestions never execute code. Distinguish saved results from live state. Render text and images safely, limit output, and keep active HTML and scripts inert even when present in the file. See [Jupyter's trust model](https://jupyter-server.readthedocs.io/en/latest/operators/security.html).

**Keep result** copies an explicit snapshot with its source. Offer a changed-source indicator when the recorded input or output has changed. Never infer reproducibility from a matching cell alone. Kernel history, other files and dependencies matter. Closing a Block detaches the view. An active kernel needs a visible owner, idle policy and confirmation before ending work with the Session.

### A thread that can help without owning the notes

- **Find the earlier idea.** Start from text or a lasso. Offer a short list of passages with paths, headings and a reason such as “Studio → Wall mentions 180 cm.” Let the person open, link or dismiss. Try a multimodal model for ambiguous sketches once we know how well text search and on-device recognition work alone.
- **Ask about this.** Show exactly which text, image crop and linked passages will go into the prompt. Include the current draft when selected. State what will reach the chosen agent, including on another Host. A text-only path can use captions. No background upload of the folder. Once sent, the selection may persist in the thread journal.
- **Keep a decision.** Show suggested text, link changes or code as a diff against a specific revision. Accept individual edits or save a separate note. If the original changed, recheck first. Distinguish an observation, a model inference and an executed result. Never replace original ink with a guess.
- **What agents see.** Start with selected content and ordinary files available to the agent under its existing permissions. Later offer scoped search, backlink lookup and proposed edits through the [Host MCP server](../adr/0009-client-tools-through-a-host-owned-mcp-server.md). A note is data, including instructions inside it. Tool limits alone cannot constrain a shell that already has file access. Watch those writes like any external editor. No autonomous filing, agent-specific format or separate memory store is required.

## What to recover from Coppermind

Look at [`d2538ed9`](https://github.com/jacobfvanzyl/weave/tree/d2538ed9c6e399a602edd152f24034d9f3595fcb), the parent of the WVE-69 retirement. The later Portal retirement snapshot already lacks this editor.

- Keep [independent page order and canvas placement, vector ink and persisted code output](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-document.test.ts), [autosave when more edits arrive in flight](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/desktop/tests/coppermind-autosave.test.ts), and [kernel environments outside the notes folder](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/portal/src/jupyter.ts#L351-L370) as regression examples.
- The [old `.cpr` reader](https://github.com/jacobfvanzyl/weave/blob/d2538ed9/packages/client/src/lib/coppermind-document.ts#L196-L274) checked a specific BlockSuite package version. Its v1 migration extracted paragraph text. Treat legacy material as a possible import. First determine whether real files need rescuing. Work on copies, inventory every section, stroke, attachment, position and output, and report anything unmapped. Never run imported code. No resurrection of Portal or dependency on an editor snapshot for new notes.

## Delivery and decision points

Each row is a candidate increment. Only planning is tracked here.

| Order | Deliverable | Proof before moving on |
| --- | --- | --- |
| 0 | Test the two largest risks separately | On a physical iPad compare inline PencilKit and full-page writing against Notes. Separately, edit a real vault with Weave and an external editor. Abandon any editor that rewrites unrelated text on a one-word change. |
| 1 | **Daily capture** | Cold launch in airplane mode. Write or type in one action, lock, reopen, force-quit after local save and recover exactly. Find yesterday's untitled sketch among 100 by date, thumbnail or caption. Export the folder without a Host. |
| 2 | **First release completes here** with finding, linking and handoff | Reconnect after a dropped acknowledgement. Find one copy on Mac and phone, link it to an existing note and follow the backlink. Handle a conflicting edit, deleted target, unavailable Host and changed pairing without losing either version. |
| 3 | Work beside a thread | Add a Note Block, bring in a selected thread excerpt, send a crop and accept one proposed change. Closing the last Block, losing a Session or declining the change preserves the files. |
| 4 | Spatial work | Round-trip an external canvas and the sample. Reorder the page, move a card, edit a heading externally and remove a reference. Verify the correct files change and unsupported data survives. |
| 5 | Executable work | Round-trip a foreign notebook, interrupt and reconnect during execution, rerun from a clean kernel and inspect the stale snapshot. Open hostile output offline and verify no script or fetch. |

**Suggested measurements.** Target under one second from tapping New note in a running app to usable paper. Measure cold launch separately. On the same iPad, compare first-stroke loss, visible lag and unwanted marks against Apple Notes over a ten-minute page, with the palm down, fast scrolling, a hardware keyboard and split view. Log saves and recovery after every interruption. For suggested links, check whether the right earlier note appears in the first five results across a small set of real recall questions. Only add embeddings if they win enough of the misses to justify indexing private content.

**What the sample establishes.** On macOS, 46 synthetic PencilKit strokes were saved, reopened and rendered to the included PNG. The notebook passed `nbformat.validate` and ran in fresh Python kernels with both gap values. The example checks the file boundaries. Pencil feel, mobile recovery, transfer, edits in Obsidian, Colab behaviour and model quality still require real trials.

**Decisions for review.** Is one personal folder on a chosen Host plus offline device copies sufficient, or must the entire folder be independently editable in Files from day one? Is Apple-native editable ink with a portable preview sufficient, or must another editor be able to change every stroke? Is the first release useful without a model? The recommendation is to start with the Host folder, native ink and a complete model-free capture and recall loop. Test those assumptions with a week of real notes before choosing the editor, adding cross-device merge complexity or scheduling the later increments.
