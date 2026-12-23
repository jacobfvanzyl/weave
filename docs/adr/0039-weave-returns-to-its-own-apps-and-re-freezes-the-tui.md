---
status: accepted, amended by ADR 0053 on the preferred surface for new work
date: 2026-12-07
---

# Weave returns to its own apps, and re-freezes the TUI

On 2026-12-04, ADR 0038 (WVE-250) reversed WVE-199: it made Rex the person's desk, revived the TUI as the interactive client inside Rex blocks, froze the weave app, holders and Host-kept layouts, and planned to remove device pairing and carried connections from the Dispatcher (WVE-253).

On 2026-12-07 the person decided to reverse course and refocus on weave's own apps for two reasons that are structural to Rex:

* **Weave cannot be limited to terminals.** Even if Rex adds non-terminal blocks in the future, today everything in Rex is a terminal running a shell or a TUI. Weave needs native, non-terminal surfaces—rich thread views, MCP Apps views (`weave.view`, WVE-96), streamed Mac windows (`weave.screen`, WVE-246), user-defined Block types (WVE-206) and Surfaces (WVE-184, WVE-237)—without working around terminal constraints.
* **Hosts should be an implementation detail, not the primary axis.** In Rex, hosts are a core idea implicit in the architecture: sessions belong to a specific computer's Rex server and the person navigates by computer. In weave's own apps, the Dispatcher is the hub (ADR 0030), so Projects, Sessions, Bots and threads sit above the Hosts they run on, making which Host runs a given piece of work an implementation detail.

Because ADR 0038 froze rather than deleted the app, holders, layouts and Dispatcher device carrying, nothing destructive had landed (WVE-253 was never started).

## The decision

Weave returns to its own apps (Mac, iPad and iPhone in one Tauri shell) as the interactive client, restoring ADRs 0022, 0030, 0031, 0032, 0033 and 0034:

* **The app is developed again.** It lists the person's Bots and their Sessions under their Projects, lays each Session out as tabs of Blocks kept by its Host (ADR 0031), draws terminals in the page with libghostty-vt in WebAssembly against `weave-holder` (ADR 0022), and reaches every Host through the Dispatcher (ADR 0030).
* **The TUI (`weave-tui`) is frozen again,** on the same terms as ADR 0034: it keeps building with the workspace, its tests and snapshots pass, clippy stays clean, and it takes only fixes that keep it working against the Host protocol. Nothing new is built for it. What WVE-254, WVE-258, WVE-261, WVE-262 and WVE-263 built in `tui/` stays in place rather than being stripped now; retiring weave's Rex integration stays WVE-207.
* **Device pairing and carried connections stay in the Dispatcher** (ADR 0030). `WVE-253` is canceled.
* **ADR 0025's Rex opener (`[rex] open_threads`) returns to opt-in (`false` by default) for paired-device openings only,** reverting WVE-264 so a Host never opens Rex tabs or attaches TUI clients behind the app's back.
* **A joined Host's CLI authentication (`Auth::Host`, WVE-260) stays.** It is additive alongside device pairing and lets the CLI on a headless Host reach the Dispatcher without pairing that computer as a device.

## Considered options

* **Stay on Rex and wait for Rex block plugins.** Rex is closed source, its block plugins are undocumented, and even with custom blocks Rex's architecture remains host-centric rather than Project- and Bot-centric.
* **Revert the Dec 4 TUI commits (`WVE-254`, `WVE-258`, `WVE-261`, `WVE-262`, `WVE-263`) immediately.** Those changes are isolated to `tui/` and hidden flags in `cli/src/main.rs` and do not affect the Host protocol, the Dispatcher or the app. Leaving them frozen in place avoids churn now and lets `WVE-207` remove Rex integration cleanly once the app no longer needs any fallback.

## Consequences

* **Supersedes ADR 0038,** and restores:
  * **ADR 0018 and ADR 0034:** the TUI is frozen again, and the app is the interactive client.
  * **ADR 0022:** `weave-holder` is active again for the app's Terminal Blocks.
  * **ADR 0025:** `[rex] open_threads` is opt-in (`false` by default) for paired devices only, and remains to be retired under WVE-207.
  * **ADR 0030:** paired devices reach every Host through the Dispatcher.
  * **ADR 0031:** Sessions, tabs and Blocks are once again the Host-kept layout documents under Dispatcher Projects.
  * **ADR 0032 and ADR 0033:** the Tauri app on Mac, iPad and iPhone is unfrozen and actively developed.
* **`CONTEXT.md` and the crate `AGENTS.md` guides** return to the app-first definitions of Client, Session, Tab and Block.
* **Linear issues:** WVE-250 and its open children (WVE-251, WVE-253, WVE-255, WVE-256, WVE-259) are canceled; WVE-199, WVE-207, the canceled app issues (WVE-96, WVE-184, WVE-206, WVE-234, WVE-237, WVE-246) and Dispatcher follow-ups (WVE-214, WVE-209, WVE-210) are reopened, with WVE-179 and WVE-212 restored to their earlier parents and scopes.
