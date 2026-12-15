# Following files, media and changes from a Thread

15 December 2026 · [WVE-297](https://linear.app/jacobfvanzyl/issue/WVE-297/polish-thread-reading-and-make-replies-actionable) · [Original casebook](2026-12-14-t3-thread-parity.md#recommended-delivery-order) · [Reading and reply actions](2026-12-15-thread-reading-actions.md)

**Try this first.** Open a file link such as `docs/release.md#L3-L5` in a reply. Check the Host name and highlighted lines. Choose a line number, extend the range and choose **Add comment**. Enter a question. In **Changes**, switch from **Reported edits** to **Git**, choose a comparison and comment on a line in the new version. Return to the draft. Both comments should be there, alongside anything you already typed. Reopen the Thread, change the file on its Host and follow the first quotation. The app should explain why it cannot show the original version. You decide whether to send the saved quotation.

The app in these captures is [0085e0b1](https://github.com/jacobfvanzyl/weave/commit/0085e0b1e71666a0dd411fc77027bc5b60d2351e). The Host is [4ab0c33c](https://github.com/jacobfvanzyl/weave/commit/4ab0c33c9282d914e59461cbb1c8b8c5ed9d82ab). The two builds have identical Host and protocol sources. The original T3 assessments remain pinned. This page records what changed in Weave and where the comparison stops.

## What to check in the app

Each row names one of the 25 phase 3 cases. The *Example* column gives the end of a link in the offline review. Append it to `review.html`, or choose the action by name. The example shows a moment in a longer test. The last column distinguishes the behaviors we can demonstrate from the parts of the upstream exercise still outside that test.

| Case | Example | Weave behavior and limits |
| --- | --- | --- |
| F02 | `#actions/file-range` | Follow Markdown links, file resources and relative or absolute paths through the Host running the Thread. A line suffix or range opens at those lines. A plain link requests the current file. A saved quote also checks its revision. |
| F03 | `#actions/file-range` | Try inline code with a path and a line number. Ordinary commands, likely domains and malformed escapes stay literal. Keep a Windows path available for copying on a Unix Host. |
| F04 | `#actions/offline` | Copy the path or original destination, preview when connected and retry after reconnect. There is no remote file-manager reveal or editor launch. |
| F09 | `#actions/reply` | Assistant pictures stay between the surrounding paragraphs. Images from a user prompt retain their own attachment area. |
| F10 | `#actions/gallery` | Step through adjacent images by arrow key or button, zoom from 50% to 400%, reset, recover from a failed item and save the displayed original. The narrow run exercises touch. Device rotation still needs a physical check. |
| F11 | `#actions/markup` | Draw a line or place a label, change color, undo and add a marked PNG to the draft. The original stays available. Try this from an image in a reply and from a file. |
| F12 | `#actions/media` | Start embedded audio and video. Both pause offscreen. Save the original bytes, including for unsupported attachments. Browser checks cover playback and download. Native picker coverage is described below. |
| F13 | `#actions/reply` | Weave shows the images supplied through ACP. A Markdown path can open a Host file. There is no attempt to infer generated artifacts, scan a provider directory or deduplicate an inferred image against a file name. |
| F14 | [ChatPane test](../../app/src/chat/chat-pane.test.tsx) | Expand **Worked** and the inspection tool. Its picture stays there. Collapse work, then step through the two reply images. The test renders the first picture before the second arrives and repeats with a replayed turn. |
| F15 | `#actions/document` | Search, go to a line and wrap long lines. Source pages show up to 600 lines. Small Markdown and CSV/TSV documents have rendered views. HTML stays source. PDF and archive contents have no specialized viewer. |
| F16 | `#actions/offline` | Stop a transfer between chunks, discard a late result and retry. Unsupported content can be saved within the byte limit. There is no password prompt for protected documents. |
| F17 | `#actions/permission` | Confirm the resolved path of a file outside the checkout before receiving bytes. Replacing the file or retargeting a symlink invalidates the old request. A grant cannot load adjacent assets. |
| M13 | `#actions/reported` | A reported edit belongs to its tool call and prompt. Follow it back to the transcript. Repeated attempts and failed edits retain their own status. A reported edit alone says nothing about the current checkout. |
| M14 | `#actions/comparison` | Check both line numbers, added and removed text, individual context gaps and a missing final newline. Tests include CRLF, empty files and non-ASCII text. |
| M15 | `#actions/git-image` | A shortened Git list and a binary, unavailable, conflicted or oversized file have separate states. Retry failures or open the current file where possible. Weave cannot infer that a provider omitted part of a turn. |
| M16 | `#actions/commit` | Compare HEAD with disk, a local branch's merge base with HEAD, or a recent commit with its first parent. The Thread selects the checkout. There is no repository switcher in this view. |
| M17 | `#actions/comparison` | Choose unified or split lines, visible whitespace and a blue/amber palette. Narrow screens keep one column. |
| M18 | `#actions/git` | Filter paths, including prior names. Find steps through loaded changes and reveals hidden matches. Git keeps up to eight open comparisons. Reported edits load in groups of 30. This is a flat list, with no folder tree or whole-repository text search. |
| M19 | `#actions/comments` | Select a range on either side. Check the side, path, line numbers, quoted text, comment and revision after reopening. A file ending in `.diff` remains ordinary source. |
| M20 | `#actions/stale` | No Git lookup is needed to render a reply or restore the draft. Following or sending a quotation checks its source again. When a source is stale, the user must explicitly choose to send the saved text. |
| M21 | `#actions/git-file` | Enter from a reply or **Open current file**. Closing the file returns to the comparison. Adding a comment focuses the draft. The viewer is read-only and has no workspace editor. |
| N02 | `#actions/find` | Check the rendered words across emphasis, whitespace, line endings and footnotes. The highlight must land on the intended occurrence. |
| N03 | `#actions/find` | Invoke Find in the focused Thread, wrap in both directions, reveal folded work and use Escape. Work that you opened manually stays open. |
| N04 | `#actions/find` | New matches before the selected passage can change the count without moving the selection. A missing passage should be reported. This covers in-Thread Find. |
| S24 | `#actions/relationships` | **Related threads** resolves both directions of a recorded relationship by Host and saved Block. A missing or disconnected destination stays identifiable. This does not implement merge-back. |

## What the Host guarantees

- [File previews](../specs/wve-85-host-protocol.md#files) require an attached Thread. Incoming text never starts a read. A first request returns metadata. The next requests use single-use tickets that expire after a minute and return at most 256 KiB each, up to 16 MiB per file. A ticket belongs to the connection, Thread and unchanged file. Detaching revokes access. The client checks again on return to the window. Text previews accept UTF-8 up to 2 MiB and 100,000 lines.
- [Git review](../specs/wve-85-host-protocol.md#worktrees) is read-only. Working changes include staged, unstaged and non-ignored untracked files. The Host offers up to 200 local branches, 40 recent commits and 1,000 changed paths. A text comparison can return 400,000 bytes per side. The file must still occur in the selected comparison. A changed base or head requires refreshing the list.
- Neither method gives a Dispatcher or service permission to browse. An older Host can still show journaled work. A remote Thread's path must never fall back to the viewing device's disk.

## Evidence and repeatable checks

From the repository root, build the matching debug binaries before running the integration suite. The two-Host tests use temporary state, a local socket and a private Dispatcher.

```sh
cargo build --locked
cargo test --locked -p weave-host --test daemon -- file_preview git_review
cargo test --locked -p weave-host --test joined
cd app
bun run typecheck
bun run test --no-cache --maxWorkers=1
bun run mac:test
```

[The daemon tests](../../host/tests/daemon.rs) passed on macOS and Linux, including the checks for changed objects and unsupported Git sides. The [role tests](../../host/tests/joined.rs) passed on Linux. [Local client tests](../../app/src/host/local.host.test.ts) exercised identical paths on two real test Hosts, distinct repositories and a remote Block. See also [file previews](../../app/src/review/file-viewer.test.tsx), [media](../../app/src/chat/content-block-view.test.tsx), [diffs](../../app/src/chat/changes.test.tsx), [Find](../../app/src/chat/message-tools.test.tsx) and [Thread navigation and drafts](../../app/src/components/thread-view.test.tsx).

- The [lab instructions](../../app/scripts/thread-parity/README.md#check-files-media-and-change-review) cover the four `--destinations` runs and the offline report. [24 checkpoints](../../app/scripts/thread-parity/destination-checks.ts) × keyboard and touch × Chromium and WebKit × actual size and one zoom tick give 192 images. The 96 earlier action images and 480 paired render captures bring the total to 768. The action runs mount Weave's Thread view with a scripted controller. Only the paired render comparison includes T3 screenshots.
- The report verified 685 references to 479 files across three T3 revisions. On macOS, 530 selected T3 tests passed. One asset test exceeded the filesystem path limit. A Linux rerun passed all 49 tests in that group. Another 179 Git tests were excluded by the selection. Both offline browsers decoded the screenshots, followed the case links and round-tripped a review. Missing results, a mismatched revision and a substituted image each prevented assembly.
- All 1,288 Weave app tests in 124 files passed at [b55a069e](https://github.com/jacobfvanzyl/weave/commit/b55a069ebcedf47c1dba8c1860435933c66a23f9), which adds the two F14 tests and a review navigation fix after the captures. The app runtime is unchanged. The production UI suite passed 51 flows per browser across desktop, tablet and phone. The single-tab check covers both adding a second tab and returning to one. An empty composer and long wrapped text stay free of horizontal scrolling. Multiline content still scrolls vertically.
- The [native Mac check](../../app/scripts/thread-parity/README.md#check-weave-on-mac) passed 50 measurements over four launches. A test-only observer supplied Cancel and Save to the system picker in an isolated app. It checked the proposed filename and exact bytes. The signed Mac and iPad apps were installed and launched. Physical rotation, VoiceOver and a person's interaction with the iPad save and share sheets are still manual checks.

Interactive HTML supplied by an agent and changes to agent instructions have their own phases in the [delivery plan](2026-12-14-t3-thread-parity.md#recommended-delivery-order). A rendered Markdown file does not run scripts.
