# Rex's smooth scrollback, with the composer in a pane of its own

_Spike, 2026-12-04. Rex 1.0.1-preview.1 (API revision 31), Rex for Mac 1.0.1-snapshot.2280, weave at `fb9c6bdc`. The question: can the TUI in a Rex block use Rex's own scrollback, which Rex scrolls by the pixel, while the composer stays in view and takes input when the person has scrolled back?_

## In brief

- **Not in one block.** Scrollback belongs to the whole screen. In inline mode the composer sits in the viewport at the bottom of the screen, so scrolling back takes it off-screen with everything else, and no standard escape sequence pins rows while scrolled back.
- **Yes, in two blocks.** A transcript block above writes the thread's history into Rex's scrollback and has no composer. A composer block below it holds the input. Both are clients of the Host on the same thread. Tried in Rex for Mac, the person found it "works really well", best with Rex's compact panes, which remove the gaps between them.
- The TUI's inline mode already did most of the work. The spike was about 40 lines behind an environment variable, and wasn't kept.

## 1. Inline mode in a Rex block today

`weave --no-alt-screen`, run in a Rex block with the fake agent through five turns:

- **History reaches Rex's scrollback once and in order:** 352 lines, all 40 streamed chunks, every prompt (`rex capture`). The insertion through a scroll region (`insert_history.rs`) works in Rex.
- **Rex owns the wheel.** The block is on the primary screen with mouse reporting off (`rex block call … modes`: 1000, 1002, 1003 and 1006 unset), so Rex scrolls it, with Settings › Terminal › Smooth scrolling.
- **The composer scrolls away.** Scrolled back, the viewport goes with the rest of the screen.

## 2. Two blocks on one thread

`WEAVE_SPIKE_PANE` gave the TUI two roles, in `ChatWidget` and `handle_terminal_event`:

| Role | Draws | Hooks |
| --- | --- | --- |
| `transcript` | History into scrollback, and the live output (streaming text, the running tool calls) in a viewport just tall enough for it | `desired_height` and `render` draw only `live_lines`; keys without Control are dropped |
| `composer` | The status line, the composer, and whatever takes its place (permission prompts, forms, pickers, the thread panel) | `take_history` drains and discards; `lines_above_input` leaves out the live output |

The composer started the thread. The transcript block was split above it at 78 percent and attached with `weave --resume <id>`, so it replayed the thread so far. Both used a Host of their own (`WEAVE_DAEMON_DIR`, with `XDG_CONFIG_HOME` naming a config with the fake agent), leaving the person's Host alone.

- **Prompts typed below stream above:** five turns and 30 chunks landed in the transcript block's scrollback, the composer's own prompts included, as another client's.
- **A form from the agent shows in the composer block**, which needs room for it: the fake agent's form took 17 rows.
- **In the app** the person scrolled the transcript block with the trackpad while the composer block kept focus and took input.

## 3. What building it would have to settle

- **Launching the pair.** The composer could open its transcript block itself through Rex, as the thread panel already opens terminal panes (`rex.rs`). Rex's resume rule (OSC 7577, still unreported) would then restart the composer, which opens the transcript block again.
- **The composer block's height.** Forms, approvals and pickers need more rows than the composer, so the block grows while one is up and shrinks after, through Rex's resize. Rex sizes splits by ratio, not rows.
- **Focus.** Selecting text in the transcript block may focus it. The transcript block could hand focus back, or pass keys on to the composer.
- **Closing together,** and which block reports what: OSC 7501 and 7577 from the composer only, and the ⌘K picker's record naming the pair.
- **Prompt marks.** The transcript block could mark each prompt with OSC 133, so ⌘↑ and ⌘↓ jump between turns.
- **What the transcript block gives up** against the fullscreen transcript: clicking a card open, Ctrl+T, the TUI's own Find and copying rows as their source. Rex's ⌘F and selection stand in. Old history stays wrapped at the width it was written.
- **Outside Rex,** the fullscreen and inline modes stay as they are.
- **ADR 0038** has one thread per block; this makes it two.

## 4. Not verified

- Whether Rex keeps the scrolled position while output arrives, and how selection in the transcript block moves focus, beyond the person's overall verdict.
- Rex for iPad and iPhone.
- Images (Kitty graphics placeholders) in Rex's scrollback.
