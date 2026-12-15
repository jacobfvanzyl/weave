# Reading and acting on a Thread reply

15 December 2026 · [WVE-297](https://linear.app/jacobfvanzyl/issue/WVE-297/polish-thread-reading-and-make-replies-actionable) · [Original casebook and delivery order](2026-12-14-t3-thread-parity.md#recommended-delivery-order)

**Try this first.** Select part of a running update and choose **Comment**. Write a question, leave other text in the composer and let the turn finish. Reopen the Thread and activate the quotation in the draft. The folded work opens at the original passage. The question stays editable. A missing or ambiguous source produces a message instead of a jump to similar text elsewhere.

Of the 23 cases in the first two phases, 20 passed at the Weave scope below. One is an intentional difference and two still need manual checks. The [269 original assessments](2026-12-14-t3-thread-parity.md) describe their pinned baseline. This record covers a specific later build.

## What changed when reading

We kept Geist, JetBrains Mono, Weave's colors, the Block rail and the flat sequence of work. The body in the prose fixture still uses 14 px type on a 22.75 px line. Most of the difference came from grouping a heading with the paragraph below it and tightening space around quotes and rules.

| Height of the same prose in CSS pixels | Earlier Weave | Updated Weave | T3 Code |
| --- | ---: | ---: | ---: |
| Wide, dark | 339 | 296 | 301 |
| Narrow, light | 385 | 342 | 347 |

The three-way comparison used Chromium. Updated Weave also measured 296 and 342 in WebKit. The inputs use 744 and 364 display pixels including gutters. A tick of Mac zoom scales by √1.2, about 109.54%. At the same window size the CSS viewport narrows and the backing image gains density. The prose happened to keep its line count in both layouts. A native 1,000-point Mac window measured 1,000 CSS pixels at actual size and 913 one tick up. The harness also checked a 720 × 480-point window.

| Cases | Result | Check in the app or report |
| --- | --- | --- |
| R01–03 | Pass | Read `prose` and navigate by headings. The author is a level 3 heading. Reply headings begin at 4 and cap at 6. Soft and hard breaks differ. |
| R04 | Pass | Compare `prompt` with its replay. The two leading spaces, blank line, literal tags, math and numbers 3 and 9 survive. |
| R05–06 | Pass | Read `lists` and `gutter`. Nested tasks, a quoted fence and the 999 to 1000 transition stay aligned. The measured text starts differ by less than one CSS pixel. |
| R10–11 | Pass | In `bidi`, read the Arabic line, Hebrew list and Chinese emphasis. Check that file punctuation remains left to right. |
| R13–14 | Pass | In `notes`, navigate to the second Result and take each backlink. The two heading destinations missing in the earlier build now resolve locally. Two messages may reuse both labels. |
| S34 | Pass | Use View → Zoom In, Zoom Out and Actual Size. Check ⌘=, ⌘+, ⌘−, ⌘0, the keypad and relaunch. Keep ⌘⌥=, ⌘⌥− and ⌘⌥0 for terminal text. Block and window zoom remain separate. |
| N18 | Manual | Author names, focus, Tab, Escape and return from a jump passed automated checks. Still verify the spoken order of authors, headings, citations and controls in VoiceOver. |
| S35 | Manual | The narrow window, split, settings, dialogs, terminal and native window buttons passed. Moving to a second physical display with a live native Screen overlay remains unverified. |

For the work trace, compare `turn` while running, folded, expanded and reopened. Look for the latest action and timer, then the final answer with a compact disclosure. Expand it to recover ordered commentary and tools. Keyboard focus must expose the message actions without moving the log. Check both motion preferences. See [reading checks](../../app/scripts/thread-parity/reading.ts) and [the work log](../../app/src/chat/work-log-view.tsx).

## What to do with a reply

| Cases | Result | Check in the app or report |
| --- | --- | --- |
| F01 | Pass | In `paths`, distinguish `client/app.ts:17` from `server/app.ts:38–41`. Open the second label, compare the full destination with the path alone and copy either. No file access is needed. |
| R15, M03 | Pass | Copy a selection across emphasis, links and lists, then try a single table cell, code with backticks and text with a note. Include the referenced definition once. Exclude controls and backlinks. |
| R18 | Pass | Copy `tables` as Markdown, CSV, HTML, aligned chat text or spreadsheet cells. Check quotes, pipes, hard breaks and trailing empty cells. Spreadsheet paste protects formula-like text. A denied write leaves visible feedback. |
| R22–23 | Pass | Toggle **Wrap lines** on one snippet and **Wrap code in replies** in Appearance. Check indentation and trailing whitespace on copy. Open a completed Markdown fence. Metadata stays separate and source remains available next to or above the preview. |
| M01 | Pass | Copy a completed message or a read-only reply. The result uses source Markdown, excludes attachment bytes and reports success or failure on that message. |
| M02 | Weave choice | Plain references such as `@path` transfer to another draft. **Reuse prompt** appends to the current draft without sending. Weave does not create a T3 prompt URL or recreate T3's private context chips. |
| M04–05 | Pass | Try a backwards selection and an editable comment. Check replay, a rejected send, editing after a restart and confirmation before discarding a comment. Above 8,000 selected characters, copy and quote remain available. |

The citation keeps its location in the local draft, including the reply part and any nested preview or disclosure. It can recover a unique shifted passage within that scope. The agent receives quoted Markdown and the person's text. No local jump coordinates are sent. See [selection](../../app/src/markdown/selection.ts), [citation navigation](../../app/src/chat/citation-target.tsx) and [draft and replay tests](../../app/src/chat/message-tools.test.tsx).

Additional checks covered labelled callouts and complete Insight notes, fence filenames and syntax highlighting, and diagram source, expansion, reset and SVG copy. The minimum sampled code contrast was 5.16 to 1 in light mode and 6.32 to 1 in dark mode. A malformed diagram retains its source and offers no SVG copy.

## Evidence and how to repeat it

- The application builds came from [Weave 90c1387b](https://github.com/jacobfvanzyl/weave/commit/90c1387b30b77f331747134079b88a9391542d1c). The before captures use [bb477926](https://github.com/jacobfvanzyl/weave/commit/bb477926fbb2061ed9d9824d98de50bd54ec72e6) with the same inputs and observer. The original map used an earlier baseline. The reference remains [T3 Code Nightly 5637ac70](https://github.com/pingdotgg/t3code/tree/5637ac704f4a8fd40232386e75d41b4171fc63e8).
- Follow the [parity lab](../../app/scripts/thread-parity/README.md). Run both browsers at actual size and with `--tick`. Add `--actions` in separate runs at both scales and pass it to the report generator and verifier. **Compare** pairs the apps. **Reply actions** shows Weave keyboard and touch checks. Try `#actions/replayed-jump` and follow M04 back to the case. New runs can record their own verdicts under **Cases**.
- Across two scales, T3 Chromium and Weave Chromium and WebKit rendered 288 completed replies, 288 fresh mounts and 72 timeline states. There were 480 paired images including partial inputs and 88 Weave action images. All 479 pinned files resolved. The offline review passed in 1,280 px Chromium and 375 px WebKit. Missing indexes, stale action checks, mismatched zoom and swapped PNGs were rejected.
- All 1,258 Weave app tests in 122 files passed, including isolated Host and Dispatcher cases. All 45 production UI flows passed in each engine. The native fixture ran 50 checks across four launches. The installed Mac release passed the isolated live terminal check with a disposable Host. The signed app also installed and launched on a physical iPad Air.
- Of 1,480 selected upstream tests, 1,478 passed on the first run. Two browser tests in `FilePreviewPanel.browser.test.tsx` failed to find the selection toolbar. The isolated rerun passed all 21 tests in that file. Both runs remain visible in **Test runs**.

The clipboard checks inspect plain and rich payloads in isolation. Touch uses a scripted backwards selection and actual browser tap events. Test selection handles and the receiving spreadsheet or chat app separately on a device. The iPad launch check covers installation and process startup. No live agent, real clipboard, personal transcript or live file was needed for the paired examples.

Host-backed file access, cross-Host destinations, interactive HTML results and agent guidance remain in [later phases](2026-12-14-t3-thread-parity.md#recommended-delivery-order). The same `visual` example still shows that boundary. A Weave reply cannot execute a fenced page.
