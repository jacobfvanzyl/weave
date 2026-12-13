# Individual Mac windows in Weave Sessions

13 December 2026 · WVE-276 · Weave baseline `94e26850` except where noted

A build runs in a Terminal beside its Thread and one of two Preview windows. On the iPad,
**go to the Block**, **view the window**, **move the Mac window** and **take control**
have different effects. The first still works after Preview quits.

[Weave’s glossary][context] calls the view at this revision a **Screen** ([`weave.screen`][sourceid]).
This is the starting point for comparing App Block options. [ADR 0031][layout], restored
by [ADR 0039][apps], gives a Session in one directory on one Host a shared layout.
Each device keeps its focus, active tab and zoom. Under the WVE-203 amendment and
[ADR 0040][screens], closing a Thread Block leaves a thread that can reopen. Closing a
Terminal Block ends its terminal. Closing a Screen Block stops viewing and leaves the
app running.

## Find a window

Raycast’s [Switch Windows][ray] searches by app or title, one row per window. Return
brings that window forward. The installed Action Panel minimizes or closes by window ID
and hides by app ID. [Move and Restore][raymove] act on the focused window. The grid
cancels if focus changes while a person is choosing a region.

The [community AeroSpace extension for Raycast][raylist] groups results by workspace
and identifies the monitor. It offers Focused, Visible and All. From one row a person can
[focus a window, move it, pull it here or preview a rule][rayactions]. The [move command][raycommands]
retains the selected ID through a second picker, even when focus changes.

Weave has two useful entry points.

- [Work search][index] finds saved Screens (`type:screen`), terminals and threads without
  listing Mac windows. The [selected result][navigate] identifies a Session and Block.
  Its [action panel][actions] supports pinning and opening the containing Session.
  The picked app and title travel in the layout and may be sensitive or stale.
  On a new device the person still chooses [View window][openwindow].
- [Show a Mac Window…][picker] lists windows on request and refresh. It searches app
  and title, shows size and hidden state, and keys rows by process ID (PID) and window
  number. [The helper][windows] offers an untitled window only if it is on screen and
  the process’s sole eligible window. Two same-size windows with the same title can
  look identical. [Sill’s thumbnails][thumbs] help distinguish them but [send previews
  and titles][sillprivacy] of windows the person has yet to select.

## What moves when work changes

| Tool | Moving one window and changing focus |
| --- | --- |
| [AeroSpace][aerofocus] | `focus --window-id` visits the window. [`move-node-to-workspace --window-id`][aeromove] sends it elsewhere. Add `--focus-follows-window` to go too. Switching [emulated workspaces][aeroswitch] parks inactive windows almost entirely beyond a screen corner, then brings them back. |
| [yabai][yabaimove] | `window --focus <id>` and `window <id> --space <space>` target a specific window on native Spaces. [Sending it away][yabaisend] can refocus another at the source. [Inactive Spaces][yabaiquery] may list windows without an Accessibility reference. Those commands have to wait until the Space is visited. |
| [Weave][macmove] | Moving a Block edits the layout. [Moving a window to its own display][stage] keeps single-window capture. Minimized, hidden or full-screen windows and those on an inactive Space stay put. [Bring][bring] moves a visible window onto the Mac’s shared Virtual Desktop. |

[AeroSpace rules][aerorules] normally stop at the first match. Titles may arrive late.
[yabai rules][yabairules] combine matches in order, later values winning, with one-shot
rules and app, title, role and subrole filters. A bundle rule can suggest where Preview
goes. It cannot tell which window belongs to the build.

Weave’s [revision retry][retry] can replay a layout change. Embedding a launch or native
move in that change risks repeating it. [Bring and Return][display] already travel as
separate commands. A live desktop viewer can [choose an app][launch] from a private list
of eligible signed apps that aren’t running. The list expires in a minute. Launch requires
confirmation.
[Several new windows or a changing main window][candidate] leave the choice to the person.

## What survives a switch

**Identity and tabs.** Apple scopes [window numbers][number] to one login and
[warns against PID-only comparisons][pid]. Weave saves [number, PID, app and title][props],
[checks the owner][ticket] and [offers another pick][repick] if the window disappears.
These fields cannot establish document identity across logins.

[Native tabs][native] can change the window number. A browser drawing its own tabs can
change the document while keeping the number. AeroSpace’s [experimental mapping][aerotabs],
[off by default][aerodefault], preserves a group ID across one disappearance and one
arrival with matching Accessibility attributes. [Sill][silltabs] pairs changes by PID
and frame within two points, then [retargets the stream][follow] and transfers restoration
state. Closing one document and opening another in the same spot can pass that test.

**Sheets and input.** [Picking a window in Sill][sillpick] normally raises it on the Mac.
Staging it leaves Mac focus alone. [Sill captures the app][sillstage] on that display,
cropped to the window, so sheets and popovers inside the crop can appear.
[Weave’s single-window filter][filter] follows only the selected window even after a move.
The [Virtual Desktop][desktop] can show separate panels and unrelated content in the
same login. It never falls back to a physical screen. [Hit testing][input] blocks clicks
on unmanaged windows, even a sheet over its parent. A visible Save dialog may still need
the Mac. [Targeted input][poster] aims to leave Mac foreground focus and pointer alone.

**Handoff.** Rex’s [⌘K picker][rexpick] switches sessions. Its [API][rex] can focus a
block by ID and transfer a Rex window (a tab) between sessions with its blocks running.
[Reconnecting a client][rexrestore] recovers live programs. A server restart restores
the layout. Without a trusted resume mechanism, Rex starts a shell in the last directory.
Sill shares [one source at a time][sillone] and [stops capture][sillend] when the last device leaves.

In Weave, opening a saved Session starts no capture. Agents get no screen or input
access. Each device opts in to viewing with Screen Recording on the Mac and a
[single-use ticket][protocol]. Moving or controlling also requires Accessibility.
Only an explicit request on the Mac can prompt for either grant. A changed source
revokes [local viewing consent][consent].
[Hiding a Block][hide] drops its stream. Returning to the tab can reopen it, while
[changing Sessions][mount] resets that choice.

[Viewers][join] share one capture per window. The first requests placement. The latest
join or resize sets the requested size. [Control][control] transfers explicitly per
capture, releasing held input first. A [phone shows one Block][phone], so switching to
the Thread can disconnect the last viewer and send the window home. Joining on iPad first
keeps the capture alive but may resize it.

[Returning a window][return] attempts to restore its frame. Follow-up `8c78fe4a`
[verifies actual geometry][settle] and retries partial returns. For in-place resizing,
[Sill][sillreturn] respects a later manual resize or restores the old size at a new
position. Neither mechanism reopens a document.

## Choices for Weave

- [Threads and terminals][place] reuse existing Blocks. [Show a Mac Window][fresh] can
  place another view. Should a repeat pick go to the first Block or add a view here?
- When the last viewer leaves, should the window return to the Mac or stay on a separate
  display without capture? Keeping it there aids handoff but leaves it off the desk.
- Should sharing stay with one native window or follow a tab group that could reveal
  another document? What evidence would justify the switch?
- After relaunch, should the Block offer a new pick, suggest a match or reopen a document?
  The last requires a durable target and authority beyond today’s picker.

Source review only. Public Mac resources checked were Raycast 2.16.2.0
(`main-window-4qIQ8BAb.js`), Rex 1.0.1 build 2338 (`Rex.sdef` lines 65–93 and 159–174,
plus App Intents) and Sill 0.5.1 build 563 (`Info.plist` only). Sill behavior comes from
the linked upstream revision. No live UI, device sessions or private app data were used.

[context]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/CONTEXT.md#L145-L169
[sourceid]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/protocol/src/screens.rs#L38-L64
[layout]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/docs/adr/0031-the-app-lays-out-blocks-in-sessions-their-host-keeps-under-projects-the-dispatcher-keeps.md#L71-L95
[apps]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/docs/adr/0039-weave-returns-to-its-own-apps-and-re-freezes-the-tui.md#L8-L24
[screens]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/docs/adr/0040-the-host-shares-a-window-or-a-dedicated-virtual-desktop.md#L13-L51
[ray]: https://manual.raycast.com/navigation
[raymove]: https://manual.raycast.com/window-management
[raylist]: https://github.com/raycast/extensions/blob/39363c18ea77f7bb8e5da866e6ec5289aadfc6e4/extensions/aerospace/src/switchApps.tsx#L195-L288
[rayactions]: https://github.com/raycast/extensions/blob/39363c18ea77f7bb8e5da866e6ec5289aadfc6e4/extensions/aerospace/src/switchApps.tsx#L117-L182
[raycommands]: https://github.com/raycast/extensions/blob/39363c18ea77f7bb8e5da866e6ec5289aadfc6e4/extensions/aerospace/src/utils/aerospace.ts#L401-L426
[index]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/session/work-index.ts#L41-L100
[navigate]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/app/workspace.ts#L54-L78
[actions]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/app/work-actions.ts#L28-L65
[picker]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/window-picker.tsx#L22-L107
[windows]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/Windows.swift#L16-L92
[thumbs]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/WindowCatalog.swift#L594-L618
[sillprivacy]: https://getsill.app/privacy
[aerofocus]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/docs/aerospace-focus.adoc#L11-L20
[aeromove]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/docs/aerospace-move-node-to-workspace.adoc#L12-L40
[aeroswitch]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/docs/guide.adoc#L439-L453
[yabaimove]: https://github.com/asmvik/yabai/blob/b96339d1f8c2bbb45387154da830e96c987a116c/doc/yabai.asciidoc#L367-L395
[yabaisend]: https://github.com/asmvik/yabai/blob/b96339d1f8c2bbb45387154da830e96c987a116c/src/window_manager.c#L2098-L2127
[yabaiquery]: https://github.com/asmvik/yabai/blob/b96339d1f8c2bbb45387154da830e96c987a116c/doc/yabai.asciidoc#L540-L602
[macmove]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/session-view.tsx#L598-L611
[stage]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/Stage.swift#L126-L159
[bring]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/DesktopWindows.swift#L119-L165
[aerorules]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/docs/guide.adoc#L538-L589
[yabairules]: https://github.com/asmvik/yabai/blob/b96339d1f8c2bbb45387154da830e96c987a116c/doc/yabai.asciidoc#L605-L664
[retry]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/host/sessions.ts#L253-L303
[launch]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/docs/specs/wve-276-daily-work.md#L192-L203
[candidate]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/ApplicationWindow.swift#L43-L93
[number]: https://developer.apple.com/documentation/coregraphics/kcgwindownumber?language=objc
[pid]: https://developer.apple.com/documentation/appkit/nsrunningapplication/processidentifier
[props]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/session/blocks.ts#L9-L27
[ticket]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/host/src/screens/mod.rs#L391-L432
[repick]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/screen-block.tsx#L215-L226
[native]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/docs/util/interpolation-vars-window.adoc#L1-L5
[aerotabs]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/Sources/AppBundle/tree/MacApp.swift#L398-L421
[aerodefault]: https://github.com/nikitabobko/AeroSpace/blob/a35cf1960637f0416ecd5375b28ba726a432bc2f/Sources/AppBundle/config/Config.swift#L40-L47
[silltabs]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/CatalogWindows.swift#L100-L137
[follow]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/StreamCoordinator.swift#L5934-L5950
[sillpick]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/StreamCoordinator.swift#L2634-L2655
[sillstage]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/VirtualStage.swift#L509-L519
[filter]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/Controller.swift#L109-L139
[desktop]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/DedicatedDesktop.swift#L112-L134
[input]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/ScreenCore/Desktop.swift#L94-L162
[poster]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/InputPoster.swift#L7-L37
[rexpick]: https://www.superlogical.com/rex/docs/reference/mac-actions
[rex]: https://www.superlogical.com/rex/docs/reference/api
[rexrestore]: https://www.superlogical.com/rex/docs/features/session-restore
[protocol]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/protocol/src/screens.rs#L80-L112
[consent]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/visible-screens.tsx#L1-L43
[hide]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/screen-block.test.tsx#L38-L84
[mount]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/app-shell.tsx#L170-L209
[join]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/host/src/screens/capture.rs#L302-L420
[control]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/host/src/screens/capture.rs#L543-L569
[phone]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/session/view.ts#L28-L42
[return]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/screen/Sources/WeaveScreen/Stage.swift#L422-L461
[settle]: https://github.com/jacobfvanzyl/weave/blob/8c78fe4abf300de924e1efa1e07f05340543ad5d/screen/Sources/WeaveScreen/WindowReturn.swift#L19-L69
[sillreturn]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/WindowRestore.swift#L93-L111
[place]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/session-view.tsx#L358-L392
[fresh]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/session-view.tsx#L849-L854
[openwindow]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/app/src/components/session/screen-block.tsx#L69-L104
[display]: https://github.com/jacobfvanzyl/weave/blob/94e2685057289b8d740e7edd33bb108553f2d5e2/host/src/screens/capture.rs#L578-L604
[sillone]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/README.md#L206-L226
[sillend]: https://github.com/Saffsanity/sill/blob/7327a7a73273056f3a2884b965ffdc19d922689e/Sources/SillHost/StreamCoordinator.swift#L916-L941
