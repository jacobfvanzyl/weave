# Reading and reviewing native Threads on Mac and iPad

17 December 2026 · [WVE-297](https://linear.app/jacobfvanzyl/issue/WVE-297/polish-thread-reading-and-make-replies-actionable) · [Installed app sources](https://github.com/jacobfvanzyl/weave/commit/1c869fdd354b76d6b741c7682f032591256b4773)

Open a Thread on the [paired pilot](../specs/wve-338-paired-ag-ui.md). Ask Pi
to show how a build changed from 12 to 8 minutes, with a button to switch
units. Ask it to revise the result to 6 minutes. On the second device, open
the same Thread. The chart stays beside the first answer. Its menu offers
both the latest version and the original. The earlier written answer remains
part of the conversation.

## What moved

The [reading and actions work](2026-12-15-thread-reading-actions.md) and
[file and media review](2026-12-15-thread-destinations.md) predate the
move to Pi Durable. The previous Phase 4 checkpoint included twelve pending
files. The integration preserved those changes, then replaced the old
publication and access assumptions.

* [The conversation](../../app/src/chat/native-transcript.ts) now projects
  the same entries into the standalone view and Session Blocks. The paired
  AG-UI path carries the source cursor too. Find, headings, work folds,
  tables, diagrams, copy and quotes use the existing reader. A steer,
  decision, failure or stop remains visible. Partial text gives way to
  committed text when the view receives the next state.
* [The owner view](../../app/src/host/thread-resources.ts) can stage photos
  and text files with a prompt. Marking up an image adds a copy to the draft.
  Sending a prompt shares its contents with the configured model. A replayed
  attachment uses the saved bytes. A path in a reply refers to the current
  Working Tree and can fail when access changes. Paths outside the grant
  stay available to copy. The reader cannot expand its own grant.
* [Change review](../../pandofs/review.ts) distinguishes reported edits,
  comparison with the imported baseline, and an explicitly authorized Git
  source for branch or commit review. The installed sample has no Git grant.
  None of these reads requires starting a shell. The earlier Host-specific
  file permissions and absolute machine paths do not carry over.
* [Pi](../../durable/native/publications.ts) commits the Visual with the
  tool outcome. A revision needs the owning handle and current version.
  Each saved body has a separate [owner read](../specs/wve-309-thread-v2.md#private-resources).
  The entry, generation, revision and digest must agree. A public reference
  grants no read. Tools, Applications and generic AG-UI clients do not gain
  a way to request another conversation's bytes. Text clients retain a
  conclusion. Closing a view leaves the Thread and its Processes alone.

## Comparison with the original casebook

The [casebook](2026-12-14-t3-thread-parity.md#recommended-delivery-order)
describes a larger product. These are the boundaries of the Weave pilot.

| Cases | What to look for |
| --- | --- |
| V04–09 | One inline page or one authorized relative path, at most 512,000 UTF-8 bytes. The optional [private preview](../../durable/platform/README.md#visual-preview) can reuse the latest checked inline content by digest. The helper uses a fixed viewer, a fresh sandboxed browser and a capture limit of 4,000 CSS pixels. No fetching page dependencies or embedding arbitrary local files. |
| V10–12 | A static first view, theme variables and a limited set of scripted interactions. The viewer blocks direct access to the app and its tools. A title of up to 200 characters and a text alternative travel with the publication. Ordinary tool text and Markdown remain inert. |
| V13–18 | One page at its original position with surrounding work folded or open. The selected revision controls its caption. An identical adjacent answer appears once. Expansion keeps the inline copy in place. Zoom runs from 50% to 200% in steps of 25. Link requests require a person's action. |
| V19–20 | Reopening reads the exact saved version. A disconnected open view can show up to 32 previously verified pages from memory with an offline label. A new view needs authorization again. There is no permanent device cache. Closing keeps history. Forking, destructive deletion and shared-blob pruning are outside this pilot. |
| T09–12 | Work, steers, failures, stops and later answers follow native entry order. The app shows only information the authority emits. |
| T13–14 | Weave has no explicit superseded-attempt relationship or global T3 visibility modes. A repeated prompt cannot establish supersession. The reader uses individual work folds. |

## What ran

* The [comparison harness](../../app/scripts/thread-parity/README.md) captured
  728 new Weave images in Chromium and WebKit at actual size and one Mac
  zoom step up. It reused 160 checked reference images from the earlier
  T3 revision `5637ac70` with the same corpus. The 888 total include 120
  Weave Visual captures. Offline review, navigation, export and reimport
  passed at 1,280 px in Chromium and 375 px in WebKit. The 269 casebook
  entries are reference material. A screenshot alone cannot establish a pass.
* All 1,241 app tests passed. When recording a second run, the Mac inbox
  focus check timed out. Both inbox tests passed in isolation and the next
  full run passed all 1,241. The report keeps the failure and full rerun.
  Both browser engines passed all 69 production flows apiece, including
  native replies on three layouts. Separate viewer tests covered isolation,
  resizing, theme changes, keyboard events and runaway script fallback.
* All 50 native Mac measurements passed across four launches. The installed
  app's isolated terminal stayed connected through two million lines. Of
  190 Node cases, 181 passed in the main run. The remaining eight Docker
  cases and the sandboxed Linux preview case passed in their required
  environments. All 13 Worker cases and 65 Working Tree tests passed.
  Rust protocol and schema tests passed on macOS and Linux.
* [Authority tests](../../durable/test/publications.test.ts) exercised lost
  replies, stale revisions, independent access, a move during approval,
  detachment, revocation and restart. Two paired clients also recovered the
  same revision after the test Worker and Dispatcher restarted.
* On the homelab the real model privately previewed both versions at 390
  and 728 px. Two independent clients checked both SHA-256 digests before
  and after restarting Pi. Mismatched entries, revisions and digests failed,
  as did reuse of a file ticket. The installed Mac showed 720 and 360 seconds,
  switched back to the eight-minute original, and returned to the latest.
  The signed iPad Air build launched with the same Thread link and the
  Dispatcher recorded a fresh connection from the paired device.

## What still needs a person

Try Pencil and finger selection, VoiceOver, rotation, the system share and
save sheets, paste in a receiving app, a second display and recovery after
iPadOS terminates the web view. The browser exercises use scripted input
and isolated clipboard checks. The iPhone was not updated. Keep personal
projects out of the [unencrypted development sample](../../durable/platform/PILOT.md).
