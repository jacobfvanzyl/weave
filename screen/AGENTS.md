# screen

`weave-screen` is the Mac helper for Screen and App Blocks (WVE-276). One `weave-screen serve` per Host
lists windows, keeps App windows on their own displays between views and shares either a specific
window or a dedicated virtual desktop. The Mac app can
receive IOSurfaces directly. Other devices receive hardware-encoded video through the Host.
This package builds on the WVE-236 spike at `b315b0f5`. Its measurements below describe the
original window tests. The historical evidence is in `../docs/research/window-capture-prior-art-and-a-host-capturer.md`
and `../docs/research/sill-window-streaming-and-a-screen-block.md`. Read the root `AGENTS.md` first.

It is a Swift package, apart from the Cargo workspace: ScreenCaptureKit and VideoToolbox, Apple
frameworks only, no third-party dependencies, macOS 14 or later.

## Building

```bash
mount | grep '/Volumes/External ' || exit 1
swift build -j 1 -c release --package-path screen   # screen/.build/release/weave-screen
mount | grep '/Volumes/External ' || exit 1
swift test -j 1 --package-path screen
```

Use SwiftPM directly. `.build/` is ignored. For isolated builds give both commands the same
`--scratch-path` under `/Volumes/External/Build`. Default tests use synthetic geometry, commands,
frames and an offscreen IOSurface. They never create a display, list windows, ask for a privacy
grant or post input. Keep live verification separate and use a consenting test account with
throwaway windows only. Verify both codecs and the local surface path, view-only mode, focus
transfer, resize, restore, disconnect, permission loss, display removal and screen lock.

For a Mac with both H.264 and HEVC hardware support, set `WEAVE_SCREEN_TEST_CODECS=1` when
running `swift test`. The fixture encodes portrait and landscape IOSurfaces, requests fresh
keyframes and decodes the resulting stream in memory. The same-size restart test also checks
that a surface-only interval cannot replay pixels from the previous encoder. The stall tests
hold a private work queue to simulate a stuck encoder. With the codecs enabled they also
keep a real encoded frame idle beyond its deadline and request a new keyframe before
stalling the next frame. `WEAVE_SCREEN_TEST_PRIVATE_API=1` also
checks the current system's Objective-C selectors, type encodings and AX number lookup symbol
without creating a display.

To verify that the app decodes the helper's actual output in a browser, give
`WEAVE_SCREEN_TEST_VIDEO_DIR` a fresh directory for those synthetic frames. From the
repository root with the matching Playwright browsers installed in `app/`, run

```bash
mount | grep '/Volumes/External ' || exit 1
frames=$(mktemp -d) || exit 1
WEAVE_SCREEN_TEST_CODECS=1 WEAVE_SCREEN_TEST_VIDEO_DIR="$frames" \
  swift test -j 1 --package-path screen --filter offscreenEncodeResizeAndDecode &&
  (cd app && bun run build &&
    bun run ui:check --video-dir "$frames" &&
    bun run ui:check --browser webkit --video-dir "$frames")
```

The fixture writes `h264.bin` and `hevc.bin` without overwriting files. Each browser
replays the codecs it advertises through the app's player. The check verifies the dimensions,
grey centre and four coloured corner markers on both sides of a resize. The markers catch
mirroring and chroma errors. The player can request a replay of a keyframe.
It uses no windows, real displays, sockets or permissions. Keep relay and live checks separate.

**Separate live test, disabled by default.** `liveDedicatedDisplayLifecycle` creates a temporary
virtual monitor in the current login and removes it. Even a temporary monitor can rearrange the
physical desktop. Confirm it is safe to change the monitor arrangement in this login before
opting in. Set `WEAVE_SCREEN_TEST_LIVE_DISPLAY=create-one-disposable-display` for that test alone
with `--filter liveDedicatedDisplayLifecycle`. It does no window enumeration, screen capture,
Accessibility lookup or input posting. Never set this variable in the normal test environment.

- `Sources/ScreenCore` is what is pure: the wire framing and serving's (`Serve.swift`), codec strings, the output size and
  bitrate, stdin commands, the command line, the back-pressure rule, the virtual display's
  sizes, limits and place in the arrangement (`VirtualLayout.swift`), and the local path's service
  name, the frames it keeps and the pool it needs (`SurfaceHold.swift`), and input: its stdin
  commands, coordinates and key codes (`Input.swift`). `Desktop.swift` covers safe display identity,
  placement and hit testing. `InputFocus.swift` invalidates queued input on a handoff.
  `DesktopReadiness.swift` ties each control grant to the first picture of the current geometry.
- `Sources/SurfacePort` is C: the Mach messages that hand a surface to the weave app on this Mac
  (check-in, subscribe, send, receive), which the app's core mirrors in Rust
  (`../app/src-tauri/src/layers/mac.rs`). `Tests/SurfacePortTests` sends a surface across within
  one process.
- `Sources/WeaveScreen` is the program: `Capture.swift` (ScreenCaptureKit), `Encoder.swift`
  (VideoToolbox), `Sink.swift` (the stdout writer, which captures share, and each capture's
  back-pressure), `Controller.swift` (one capture from start to stop), `Server.swift` (`serve`, and
  the captures a process runs), `Main.swift` (the command line, and `capture`'s stdin and signals),
  `Windows.swift` (`list`, and one window's live title), `Verify.swift`,
  `VirtualDisplay.swift` (private display and AX identity APIs), `Stage.swift` (a single window on
  its own display and repair after a killed run), `AppWindows.swift` (assignments and the captures
  that borrow them), `KeptWindow.swift` (the retained display and its window's identity),
  `WindowReturn.swift` (verification of the restored frame), `DedicatedDesktop.swift` (lifetime, filter and
  commands for a whole virtual desktop), `DesktopWindows.swift` (window management and input),
  `DesktopApplications.swift` (explicit selection and launch), `ApplicationCatalog.swift`,
  `ApplicationRequests.swift` and `ApplicationWindow.swift` (signed bundles, viewer lifetimes
  and new-window checks),
  `Surfaces.swift` (the local path) and
  `InputPoster.swift` (input posted to the window's app). `Tests/WeaveScreenTests` exercises
  these boundaries without starting a screen stream or touching another app.

`Capture.swift`, `Encoder.swift`, `VirtualDisplay.swift` and `Stage.swift` are adapted from Sill
(Apache-2.0). Their headers name the upstream files and commit. Preserve those headers,
`NOTICE` and `LICENSE-APACHE-2.0` when distributing derivatives.

**Private API.** `VirtualDisplay.swift` contains the private display API bindings for
CoreGraphics' `CGVirtualDisplay`, `CGVirtualDisplayDescriptor`, `CGVirtualDisplaySettings` and
`CGVirtualDisplayMode`, which are in no public header. Every class and method is looked up by name
through the Objective-C runtime and its type encoding checked before it is called
(`VirtualDisplay.unavailable()` checks them all without making anything), so a Mac whose
CoreGraphics lacks or changed them can report the failure. An ordinary Screen window can still
be shared where it is. Both an App window and a dedicated desktop fail closed. This same file resolves `_AXUIElementGetWindow`
at runtime to match an Accessibility window to its WindowServer number and owner. If that symbol
is unavailable, bringing a window is unavailable. Keep these private APIs in this file.

## Installing on a Mac

From the repository root, `scripts/update-hosts --here-only --screens` builds and installs
the helper alongside the Host. Ordinary updates include the helper once it is installed.
WVE-236 found macOS attributed the grant to the responsible Host, `weave`. Give
`WEAVE_SIGNING_IDENTITY` an Apple Development identity to preserve the grant across rebuilds.
The script also reuses an installed helper's named Apple Development identity. A direct
developer run from a terminal may use the terminal's permissions instead.

Use `weave screens permissions` to inspect the running Host's status. Only the person at the
Mac can opt in with `weave screens permissions --request`. A paired device can inspect that
status but cannot ask macOS to display a prompt. A running Host must be the only process
starting this helper. Never run a second copy against a live session.

## The contract

The Host is written against this. A change to it is a change to the Host, and a change to the
framing or a payload's shape is a new wire version.

Exit codes: 0 success, 2 usage, 3 Screen Recording not granted, 4 window not found, 1 anything
else. Diagnostics go to stderr only.

- `weave-screen --version` prints `weave-screen <version>`, then `wire 1` and `serve 1`.
- `weave-screen permissions [--request]` prints `{"screenRecording": bool, "accessibility": bool}`
  (`CGPreflightScreenCaptureAccess`, `AXIsProcessTrusted`). Only the explicit `--request` option or
  the local permission request below can call `CGRequestScreenCaptureAccess` and request the
  Accessibility prompt. Status, listing, capture, staging, Bring and input never request access.
- `weave-screen serve` is what the Host runs: everything below, for any number of windows at once,
  in one process ("Serving").
- `weave-screen list` prints `{"windows":[{"id", "title", "app", "bundleId", "pid", "width",
  "height", "scale", "onScreen"}]}`: sizes in points, `scale` the backing scale of the display
  under the window's centre. On-screen windows first, front to back, then the rest. Only layer-0
  windows at least 40 points a side, excluding Weave, the helper and system UI (the Dock, Control Centre,
  the menu bar, Spotlight, out-of-process panels: `Windows.systemBundles`). A window with no title
  is listed only when it is its app's one window and on screen. Exits 3 without Screen Recording.
- `weave-screen capture --window <id> [--width <px>] [--height <px>] [--codec hevc|h264] [--fps <n>]
  [--bitrate <b/s>] [--stats] [--virtual-display [--scale <n>]] [--surfaces [--no-encode]]` captures that window until stdin
  closes, `stop` arrives or the window goes away. It is for developers now, as `list` is; the Host
  runs the same capture under `serve`. Defaults: HEVC, 60 fps. The output is the
  window's own pixels fitted inside the `--width`/`--height` box (either may be left out), aspect
  kept, never scaled up, sides rounded down to even. `--virtual-display` (both sides of the box
  required) first moves the window onto a display of its own sized for the box; see "The virtual
  display" below. `--scale` (1 to 4, only with it) is the Block's pixels per point.

### stdout

A sequence of frames: `kind: u8`, `length: u32` big-endian, `length` bytes of payload.

- `0x01` FORMAT, JSON `{"codec", "width", "height", "description"}`. `codec` is the WebCodecs
  codec string read from the encoder's own decoder configuration record (`hvc1.1.6.L120.B0`,
  `avc1.64002a`); `width` and `height` the coded size; `description` base64 of the `hvcC` or
  `avcC` record from the format description's `SampleDescriptionExtensionAtoms`, which is what
  `VideoDecoder.configure({description})` takes. Sent before the first frame and whenever the
  description changes (a new size), always followed by a keyframe; `resize` sends it again even
  when the size didn't change.
- `0x02` FRAME: `flags: u8` (bit 0 keyframe), `timestamp: u64` big-endian microseconds (the
  capture's presentation time on the host clock, made to go forward), then one access unit as
  VideoToolbox emits it: 4-byte length-prefixed NAL units, no parameter sets in band.
- `0x03` EVENT, JSON: `{"type":"window","title","width","height","scale"}` at start and when the
  title or size changes (points); `{"type":"closed"}` when the window went away, then exit 0;
  `{"type":"error","message"}` before a failure exit. With `--virtual-display` only:
  `{"type":"display","virtual":true,"id","width","height","scale","windowWidth","windowHeight","fitted"}`
  once the window is on its display and after each `resize` (the display's pixels and scale as
  macOS made them, the window's size on it in points, and whether it took the size asked for), or
  `{"type":"display","virtual":false,"reason"}` when the window is captured where it is instead:
  the virtual display couldn't be made or the window couldn't be moved at start, or macOS removed
  the display later. `reason` is a sentence for the person. The capture goes on either way; this
  is not `error`, which the Host keeps as the cause of the capture's end. The Host
  (`host/src/screens/capture.rs`) keeps the latest and sends it to its streams as a `display`
  frame, to one that joins later too. With `--surfaces` only: `{"type":"surfaces","service"}`
  before the first FORMAT, the Mach service the surfaces are taken from, or
  `{"type":"surfaces","error"}` when it couldn't be checked in ("The local path" below).
  `{"type":"input","available":bool[,"reason","generation"]}` at the start and whenever that changes: whether
  input reaches the window, plus a reason when unavailable. A dedicated desktop also emits
  `{"type":"desktop","windows":[…],"canOpenApps":bool,"generation":uint32}` with the managed
  window numbers, optionally `"error"` on an unsuccessful action. An empty list is valid.
  An action error leaves the capture running. Opening an app is available independently of
  input on an empty, ready desktop. Repeat both statuses on the first picture of every
  generation. If `canOpenApps` is absent the helper does not support opening apps.

Each frame is built as one buffer and written by one thread, so frames never interleave.

### stdin

Newline-delimited JSON; unknown commands, unknown fields and lines that aren't JSON are ignored.

- `{"type":"keyframe"}`: the next encoded frame is a keyframe. If nothing is on its way into the
  encoder, the last captured picture is encoded again at once, since a still window sends no frame
  to carry the request (measured: the keyframe follows the request by about 10 ms).
- `{"type":"resize","width","height"[,"scale","generation"]}`: a new output box; capture restarts at the new
  size, then FORMAT and a keyframe. With a virtual display, the display and the window take the box
  first (and `scale`, 1 to 4, if given), then a `display` and a `window` EVENT, then the same.
  `scale` is ignored otherwise.
- `{"type":"encode","on":bool}`: with `--surfaces`, encode the frames (FORMAT and a keyframe
  follow), or stop encoding them; the capture restarts in the pixel format that suits. Ignored
  without `--surfaces`, which always encodes.
- `{"type":"stop"}`, or EOF: stop and exit 0.
- Input ("Input" below). Positions `x`, `y` are fractions of the picture, 0 to 1 from its top
  left; a little outside (to -1 and 2) is the edge. `modifiers` is an array of `shift`, `control`,
  `option`, `command`, unknown names ignored.
  - `{"type":"pointer","action":"down"|"up"|"move","x","y"[,"button":"left"|"right"|"middle"][,"clicks":n][,"modifiers"]}`:
    `clicks` 1 to 3 (more is 3), 1 when absent; a `move` while a button pressed here is down is a
    drag.
  - `{"type":"scroll","x","y","dx","dy"[,"phase":"began"|"changed"|"ended"][,"modifiers"]}`:
    distances as fractions of the picture's sides, at most 10 either way, positive `dy` showing
    what is below (a web page's wheel); `phase` for a touch's or a trackpad's gesture.
  - `{"type":"key","action":"down"|"up"|"press","code"|"keyCode"[,"repeat":bool][,"modifiers"]}`:
    `code` a web page's `KeyboardEvent.code`, else `keyCode` a Mac virtual key code (0 to 127). An
    unknown code is ignored, and so is a modifier key alone.
  - `{"type":"text","text"}`: 1 to 4096 characters, typed one by one; a line break is Return.
  - `{"type":"focus","focused":bool}` grants or releases control for the explicitly controlling
    stream. Every stream starts view-only. A blur releases held buttons and keys and revokes queued
    events. The Host also sends a blur when a controlling stream disconnects or hands off.

SIGTERM, SIGINT and SIGHUP stop it too.

## Serving

macOS ties a ScreenCaptureKit connection to the program's file. When any process running that file
exits, every other running process of the same file has its streams interrupted: `capture stopped:
Failed during stream due to application connection being interrupted`, and the capture exits 1.
Measured on macOS 27.2, 2026-11-16, three ways: `weave-screen list` run during a capture; two
captures where the second ends first; and the same through a hard link or a symbolic link to the
file. A copy of the binary at another path doesn't do it. So a helper per window, or a short one to
list, cut every other Block's picture whenever one closed or the window picker opened.

So the Host runs one `weave-screen serve`, starts it on first need and keeps it. Nothing exits
beside a capture but a capture's own end, inside the process. **Never run `list`, or a second
`capture`, of the same file beside a serving helper:** its exit cuts every capture the helper
runs. A developer build in `.build/` is another file than the installed `~/.local/bin/weave-screen`,
so the two don't disturb each other; a copy elsewhere is safe to run beside either.

- **Stdout** is capture mode's frames, each after the big-endian u32 id of the capture it is for:
  `id: u32`, `kind: u8`, `length: u32`, payload, 9 bytes before the payload. The prefix and the
  frame go out in one `writev(2)`, so an access unit is never copied to join them. Two kinds are
  added. `0x04` END, JSON `{"code"}`: the capture is over, with the status its own process would have
  exited with (0 done, 1 failed, 2 a `start` that didn't parse, 3 no Screen Recording, 4 no such
  window), and nothing more comes for that id. `0x05` REPLY, JSON: the answer to a request, whose id
  the frame carries.
- **Stdin** is JSON lines.
  - `{"type":"permissions","request"[,"allowPrompt":true]}` returns a REPLY with the two
    permission booleans and `"appWindows":true`. This advertises the keep and release commands
    even when access is denied. Only a local CLI request can set `allowPrompt` through the Host. Missing
    flags, numbers and strings never request a prompt.
  - `{"type":"list","request"}`: a REPLY with `list`'s output, `{"windows":[…]}`, or
    `{"code","error"}` (3 without Screen Recording). Each confirmed App window also has a
    `binding` string. Omit it for ordinary windows.
  - `{"type":"keepWindow","request","window","pid","binding"}` keeps one visible, movable
    window on its own display. `{"type":"releaseWindow","request","window","pid","binding"}`
    returns that window. Both take exactly those fields. Use a positive UInt32 window number,
    a positive Int32 owner pid and exactly 32 lowercase hexadecimal digits for the binding.
    Reply with `{"ok":true}` on success or `{"code","error"}` with a nonzero code on refusal.
  - `{"type":"start","capture","window"[,"pid","binding","width","height","codec","fps","bitrate","stats","virtualDisplay","scale","surfaces","encode"]}`:
    a capture, with capture mode's options under these names (`"encode": false` is `--no-encode`).
    A positive window id selects a window and `pid` must match its owner when given. A zero id
    is reserved for a dedicated desktop and requires `virtualDisplay:true`, `width` and `height`.
    An App window requires its matching `binding`, `window` and `pid`, `virtualDisplay:true`
    and both dimensions. A bound start may only borrow a confirmed assignment.
    An id that is running already is ignored. With `stats`, its lines on stderr say `"capture"`.
  - `{"type":"bring","capture","window","pid"}` moves one selected application window to the
    dedicated desktop. `{"type":"restore","capture"}` returns all its managed windows. Both
    actions report the current list through a `desktop` event, as does startup.
  - On a ready dedicated desktop, `{"type":"applications","capture","viewer"}` requests a
    fresh picker. Its EVENT is `{"type":"applications","viewer","items":[{"id","name","bundleId"}]}`.
    `{"type":"openApplication","capture","viewer","id"}` consumes that viewer's list and
    replies with `{"type":"applicationOpened","viewer","id"}`. Either reply can carry a
    generic `error`. The Host assigns a positive UInt64 viewer number to each stream and
    routes these replies to that stream alone. Reject extra fields. `forgetApplications`
    with `capture` and `viewer` drops the viewer's choices and cancels pending actions
    immediately on disconnect. No reply. Never log or persist names, choices or paths.
  - Capture mode's commands, each with `"capture"`: `keyframe`, `resize`, `encode`, `stop` and
    input. Ignore commands for inactive ids. Queue up to 256 commands while a capture is starting.
    A stop cancels pending starts, including single windows being staged. Check cancellation
    before each AX write and still restore a window that was already moved. Other commands wait
    for the stream to be ready.
  - Ids are the Host's: positive, never reused while running.
- **Each capture has its own** stream, encoder, back-pressure (two frames waiting, its own), close
  watch, input poster, virtual display (a serial each, held by the process until the display is
  gone, so two made at once never share one) and surfaces service
  (`com.veezee.weave.screen.surfaces.<pid>.<capture>.<nonce>`). One ending, failing, or its window closing
  ends only it: its `closed` or `error` EVENT, then END. The stdout pipe is shared, so a Host that
  stops reading holds up every capture, each dropping its own frames.
- **ScreenCaptureKit's window list** is asked for one request at a time in the process, and given
  up on after 10 s with an error: two processes asking at once have both waited forever (measured,
  the same day), and one request that never answers must not hold up the rest.
- **The end.** Stdin closing, stdout breaking, SIGTERM, SIGINT or SIGHUP stop every capture,
  cancel pending assignments and return all kept and temporarily moved windows before exit.
  The process runs AppKit's loop from the start,
  as a `--virtual-display` capture does, since any capture may ask for a display.
- **At rest**, with nothing captured or kept, nothing runs on a clock: a thread blocked on stdin, the
  output thread waiting on its queue, AppKit's loop waiting for events. Measured 2026-11-16 on this
  MacBook Air, after two captures had run and ended: no CPU time added over a minute at rest (`ps`'s
  CPU time, to 10 ms, unchanged), 0.0 % in `top`, under one idle wakeup a second, a 13 to 16 MB
  footprint (67 MB resident, mostly shared frameworks). The Host keeps it for good once started, rather than letting it go after a quiet
  spell: an idle one costs only its memory, and its exit is the very event that interrupts other
  streams of the file, so the fewer exits the better; a Host that let it go would have to wait out
  each exit before the next capture could start.

### App windows

The Host owns Session membership and gives each explicit selection a fresh binding. Only
`keepWindow` can create a stage. Neither reopening a layout, `list` nor `start` can recreate one.
Assignments live only in this helper. Never write a binding to the repair record or a log.
After a release, a lost target or a helper restart, the Host must require a fresh selection.

- Reserve the window number on stdin, before asynchronous setup. Repeating the same keep while
  it is pending joins it. Once placed, a repeat checks the same retained window. Reject a
  conflicting owner, number or binding, including an ordinary capture already starting or running.
  Two windows of one app can belong to separate Sessions. The same `Stage.claim` also prevents
  the dedicated desktop from taking a parked window.
- Check Screen Recording, Accessibility, the unlocked login, ScreenCaptureKit eligibility and
  WindowServer visibility. Use the window's original size and display scale within the usual
  `VirtualLayout` limits. Confirm the actual placement before success. A parked window keeps
  its display and original AX element, the frame observer, and a once-a-second validity check.
  No SCStream, video encoder, surface service or input poster exists for a parked window.
- Adding a second display can make Core Graphics briefly return no mode for the first. For an
  established window stage, check the same screen’s AppKit frame and backing size against the
  requested mode and current Core Graphics bounds. A reported mismatch still fails. Creation
  and mode changes require a positive Core Graphics match. Test releasing and then adding one
  window again while a second window of the same app remains parked.
- Connecting, removing or resizing a display can also reset another display to its first mode.
  Serialize these changes in `WindowArrangement`. Pause the other App windows through verification
  and restore only the retained display and the same original AX window. Never move a replacement
  window or change a physical display. A new viewer or an encoder restart waits for verification.
  Frames and input never wait. If a window closes during either check, retire its assignment and
  report `closed`. A viewer disconnect alone leaves the assignment live. Verify two windows of one
  app in separate Sessions, a late surface subscriber to a still window and a simultaneous desktop.
- The Host shares one capture across viewers. Use `SCContentFilter(desktopIndependentWindow:)`
  and the ordinary native surface or hardware video path. Verify the original AX element, pid,
  window number, full containment, display identity, permissions and login before delivery,
  including queued output, late subscriptions and input. Pause delivery through a mode change.
  Resume only on the same verified display. Send the `display` event with that id on start and
  resize. Never emit an in-place fallback for an App window.
- `stop` drops the viewer resources and leaves the window parked. An admitted resize settles
  before a new capture can borrow the display. Explicit release cancels a resize, revokes the
  capture and waits for the original frame using `WindowReturn`. Repeated releases join any
  cleanup already underway. An absent assignment is already released. A stale key cannot touch
  a newer owner. A lock, revoked grant, closed or replaced window, or lost display also ends
  the assignment, even without a viewer. Always accept cleanup while locked. If Accessibility
  is gone or an app refuses its old frame, the Mac can choose where the window lands.
- There are at most eight simultaneous assignments, further limited by available diagonal
  corners, and 65,536 unique binding attempts per helper lifetime to bound replay tracking.
  Keep and release each have 32 pending request slots. Setup has ten seconds, including up
  to four for ScreenCaptureKit. A new capture may wait four seconds for an old one to close.
  Release allows 500 ms for a capture to drain before putting the window back.
- `AppWindowTests` uses synthetic stages and controlled pauses for cancellation, same-app
  windows, rapid reopen, stale requests, target loss, shutdown and restoration. Use the
  separate live checks with consenting disposable windows for real movement and capture.

### Bitrate

Unless `--bitrate` is given, the average bitrate is `width × height × fps × bpp`, with bpp 0.06
for HEVC and 0.09 for H.264, held between 1 Mb/s and 40 Mb/s (50 for H.264): 4.0 Mb/s for
1280×864 at 60 fps in HEVC. A still window sends next to nothing, so this is what motion costs.
It is chosen again for each new size.

### Developer use

- `capture … --out <file> --seconds <n>` writes the same stream to a file and stops after n
  seconds; stdin's EOF is ignored then, so it runs from a shell.
- `weave-screen verify <file>` decodes such a file with a `VTDecompressionSession` made from each
  FORMAT's description alone, as WebCodecs would be configured, checks the codec string against
  the description, the NAL lengths, that a keyframe follows each FORMAT and that timestamps go
  forward, and prints a JSON report (exit 1 on any problem).
- `--stats` writes a JSON line a second to stderr: `captured` (frames with new pixels), `idle`
  (frames ScreenCaptureKit marked idle, blank or suspended), `encoded`, `dropped` (replaced in the
  encoder's mailbox, dropped by VideoToolbox or by back-pressure), `bytesOut`, `encodeMs` (mean,
  from the call to its output), `cpuMs` (this process's user and system CPU that second, from
  `getrusage`), `intervalMs`.
- `WEAVE_SCREEN_DEBUG_FRAMES=1` logs each frame's status, dirty rectangles and geometry.

## The local path

When the weave app shows a window of the Mac it runs on, an encoder and a decoder between the
capture and the screen are waste. `--surfaces` hands each captured frame's IOSurface to the app,
which sets it as the contents of a layer where the Block is (`../app/src-tauri/src/layers.rs`).

- **Rendezvous.** The helper checks in `com.veezee.weave.screen.surfaces.<pid>[.<capture>].<nonce>`
  with launchd
  (`bootstrap_check_in` of a name no plist declares, as Chromium's rendezvous does), in the
  person's login session (`gui/<uid>`), which the Host's launchd service and the app share. It says
  the name in the `surfaces` EVENT. The nonce is a fresh UUID without separators, 32 lowercase
  hexadecimal characters. Keep this name off logs and remote streams. The Host gives it only to
  the requesting local app, which looks it up
  (`bootstrap_look_up`) and subscribes with a receive right of its own. Checked on macOS 27.2: from
  a terminal and from a job `launchctl submit` started, between unrelated processes.
- **Messages** (`Sources/SurfacePort/include/SurfacePort.h`): subscribe is one port descriptor, a
  send right to the subscriber's port; a surface is one port descriptor, the surface's port from
  `IOSurfaceCreateMachPort`, moved, then the frame's number and capture time (host clock,
  microseconds). Sends use `MACH_SEND_TIMEOUT` with no wait: a subscriber whose queue (5 messages)
  is full misses the frame (`surfacesMissed`), one whose port is gone is forgotten. A new
  subscriber is sent the newest frame at once, as a still window sends no other. At delivery,
  including a late subscription and queued encoded output, recheck Screen Recording, session
  lock and dedicated display identity. Each immediate local Mach send makes one fresh check
  and finishes under that permit. Retaining a frame without subscribers needs its own check.
  When sharing the capture, hand the surface to local viewers first. That check also admits
  the same frame to the encoder. A buffer without a shareable surface needs its own admission
  check. Recheck on encoded output, on every queued write, for each subscriber and for every
  new frame. Stop revokes delivery before asynchronous cleanup.
- **Keeping surfaces.** The surfaces are ScreenCaptureKit's pool's. The helper keeps the last two
  frames it sent (`SurfaceHold`) so the pool doesn't write into the one the window server is still
  compositing, and sizes the pool for it: `queueDepth` is 2 free plus 3 for the encoder and 2 for
  the local path, whichever run (`SurfaceService.queueDepth`, at most 8).
- **No encoder unless needed.** `--no-encode` starts without encoding, and the capture is BGRA,
  the window server's own format, which a layer composites as it is (no YUV conversion, no chroma
  subsampling of text). `encode` turns it on, as a client that decodes joins, and the capture
  restarts in 4:2:0 for the encoder; the local path then takes the 4:2:0 surfaces, which Core
  Animation converts as it composites. Turning encoding off discards cached and pending
  pictures and revokes in-flight output. Even an immediate return of an encoded viewer waits
  for fresh video-range 4:2:0 pixels from a new stream, with a new FORMAT and keyframe.
- **Cost, measured** on this MacBook Air (M4), macOS 27.2, 2026-11-16, a 960×600-point test
  window at 2x redrawing at 60 fps. The helper alone, boxed to 1280×864, with no subscriber and no
  encoder: about 26 ms of CPU a second; with one subscriber, 31 to 37 ms; 58 surfaces a second,
  none missed, 0.8 ms mean from capture to the subscriber's receipt (1.6 ms at most). End to end,
  through a dev Host and the release app's screen check (`../app/src/mac/screen-check.tsx`), a
  960×600 Block at 2x (1822×1200 pixels), ms of CPU a second over 10 s, three runs:

  | | local path | decoded path |
  | --- | --- | --- |
  | `weave-screen` | 24 to 41 | 45 to 74 |
  | `VTEncoderXPCService` | none | 27 to 41 |
  | the app (its core) | 22 to 31 | 23 to 61 |
  | WebKit's web content process | 4 to 5 | 72 to 107 |
  | WebKit's GPU process | 0 to 1 | 321 to 520 |
  | WebKit's network process | 0 | 10 to 19 |
  | the Host (a debug build) | 0 | 7 to 12 |

  About 55 to 75 ms a second against 500 to 830. Latency: 0.7 to 1.5 ms mean from capture to the
  layer's new contents on the local path; on the decoded path the encode alone is 6 to 10 ms,
  then the page's arrival to paint 2 to 4 ms (16 at most), with the Host and the core's relay
  between. WindowServer's CPU moved between 275 and 570 ms a second with the person's own work and
  told the paths apart no better than that. GPU time and energy weren't measured
  (`powermetrics` needs root).

## Dedicated virtual desktop

The desktop source is available through `serve` only. Its filter covers the whole display it
creates, including the desktop background and other apps whose windows appear there. It is part
of the Mac's existing login session. It provides no isolation from applications running on that Mac.
The helper excludes the Weave GUI and itself from the filter.

- **Source and identity.** One retained `CGVirtualDisplay` per helper is named `Weave Desktop`
  with vendor `0x5745`, product `0x4453`, serial 1. It must be new, active, unmirrored and neither
  built in nor the main display. ScreenCaptureKit must offer that exact display id and mode.
  The helper checks its identity and the login session before passing frames to either delivery
  path and periodically while still. On lock, disconnection, mirroring, lost permission, missing
  private API or a failed resize, end the stream. Never choose a different display.
- **Geometry.** The desktop includes the menu bar. Preserve device proportions when scaling small
  Blocks to a usable desktop of at least 800×600 points, within the 8192-pixel backing limit per
  side. Place only the new display at a diagonal corner. Resize by stopping the stream, changing
  the mode on the same display and resolving a fresh filter before capture restarts. Verify
  the observed mode in points and pixels, and the actual corner contact with no shared edges
  or overlaps. Recheck that contact on subsequent arrangement changes.
- **Resize and input.** The Host supplies a `generation` (UInt32, initially zero) for each
  desktop resize. Immediately revoke focus, release held input and report unavailable for
  that generation. Clear cached pixels. Send the new `display` before a fresh FORMAT and
  keyframe, even at the same encoded size. The local layer keeps its subscription and takes
  fresh surfaces only. After a fresh picture, repeat input status with the current generation
  even if the geometry and status are unchanged. Coalesced resizes acknowledge only the last
  picture. Control always requires a new focus request.
- **Windows.** Viewing needs Screen Recording. Bring and Restore also require Accessibility.
  A visible, ordinary app window must match both the selected number and pid. Check those
  against its AX element before moving. Preserve its original frame, refuse full-screen,
  hidden, minimized, immovable and already managed windows, and forget a window the person
  takes off this display. Restore on request and before releasing the display. The original
  frames are in memory for this source. On abrupt process death, macOS chooses the locations.
  After tiling, check the entire saved frame before removing the display. A window can
  already be on its original monitor and still have the tile’s height. `WindowReturn`
  gives AppKit up to half a second for the batch, with at most two corrections per
  partially restored window. Verify both **Return a window** and a direct disconnect
  from Tile. Cascading first masks a failure to resize.
- **Open an app.** Scan only following a viewer's request. Offer up to 256 visible, regular,
  signed applications directly inside `/System/Applications`, `/Applications`, `~/Applications`
  or their Utilities folders. Exclude running apps, Weave, aliases and redirected paths.
  Give each viewer a fresh UUIDv4 per choice for at most 60 seconds. A new list replaces
  the previous one. Check paths, executable, signature, bundle identity, the current
  display, permissions and lock again before opening. Use NSWorkspace's application
  launcher without activation, arguments, documents or a request for a new instance.
  macOS or the selected app can still show its own UI. Never quit it.
  Only bring a new, visible, movable main window of the process that launch returned.
  If the process was already present, the identity changes, several windows appear or
  the result is unclear, leave it alone and invite the person to choose a window.
  Limit listing to six seconds and launch plus window discovery to eight. Cancel on
  disconnect, lock, loss of permission, resize, restore or teardown. Keep discovery
  and waiting for app replies off the input and capture paths. Test with synthetic
  metadata, clocks and window snapshots. A read-only signature test checks only
  `/System/Applications/TextEdit.app` when present. Never enumerate apps, launch one,
  inspect running processes or request a privacy permission in ordinary tests.
- **Control.** Bringing a window and enabling control are separate decisions. A desktop with
  no managed windows remains view-only. After explicit focus, hit-test the current geometry in
  front-to-back order. Only a fully contained managed window with its original owner receives
  events. Other windows block clicks. Key presses require a click within this grant. Blank
  desktop, menus, popovers and other windows receive no input. All events go to a process
  and named window. Never post to the global event stream or move the physical pointer.

## One window on its own virtual display

A window macOS doesn't draw (minimized, hidden, on another Space, fully covered) sends no frames,
and a window is captured at its own shape, letterboxed in a Block of another. `--virtual-display`
is Sill's answer: the window moves onto a display that exists only in software, sized for the
Block, where nothing covers it and it has the Block's shape and pixel density. The capture after
that is the same window filter, so FORMAT, FRAME, the other EVENTs and idle frames are unchanged.

- **Event loop.** `serve`, and a `capture` with `--virtual-display`, run `NSApplication` (activation
  policy `.prohibited`: no Dock icon, no menu bar) on the main thread, which the display needs
  (Sill, measured on macOS 27: without it the process never sees the display's modes). Every other
  invocation runs without AppKit.
- **Size.** The window is the box in points: pixels over the scale, rounded down. The scale is 2
  unless `--scale` (or `resize`'s `scale`) is under 1.5, then 1; a 3x device gets 2x, so the window
  is drawn one pixel per Block pixel, at two thirds of the size the device would draw it. The
  display is the window's size plus the menu bar macOS draws at its top (measured from `NSScreen`
  once it exists: 30 points on macOS 27.2; assumed 40 until then), with the window under the menu
  bar. **Limits:** the display is at least 800×600 points, since macOS calls smaller modes unusable
  for a desktop and brings such a display up at 1x whatever was asked (measured: 640×400 at 2x came
  up 1280×800 at 1x; 1000×700 at 2x came up at 2x in 0.3 s); a smaller Block's window sits in its
  top left with the rest of the display empty and uncaptured. The window is at least 100 points a
  side. A side of the display is at most 8192 pixels (4096 points at 2x), and the window with it;
  a larger box is held there and the capture fitted into the box as without a display (`fitted`
  false). An odd box side loses its last pixel (the box is even already; at 2x an odd number of
  points is fine). An app that holds its window larger than asked (its minimum) gets the display
  grown to it and the picture fitted into the box; a window of a fixed size moves at its size.
- **Identity.** Vendor `0x5745`, product `0x5343`, serial the lowest of 1 to 64 neither online nor
  held by another capture in the process, so several captures each have their own display and macOS
  sees the same few identities run to run. Checked 2026-11-16: two at once in one serving helper
  came up as serials 1 and 2, and one ending left the other's display and stream alone.
  Named `weave-screen <serial>` in System Settings while it exists.
- **Resize** changes the display's mode in place (`applySettings:` again; same display id, no new
  display, nothing flashes), then moves and sizes the window, then the capture restarts as for any
  resize. The descriptor allows up to the 8192-pixel limit from the start, so no resize needs a new
  display.
- **Moving the window** is Accessibility (`AXUIElement` position, size, position), which doesn't
  raise or focus anything. Without the Accessibility permission, a `display` EVENT says so and the
  window is captured where it is. Match the window number and pid exactly. If no element matches,
  leave the window where it is. Before the move, keep the original global frame in memory and
  on disk for recovery. A window title is unnecessary for this.
- **Windows that are refused**, each with a `display` EVENT and the window captured where it is:
  minimized (moving it would bring it back onto the person's screen), full screen, its app hidden,
  not on a Space the person can see, a position that isn't settable, and one that doesn't land on
  the display (at least 90 % of it inside) within a second of the move, which is put back first.
- **Putting it back.** For a temporary stage, `stop`, EOF, SIGTERM, SIGINT, SIGHUP, `--seconds`,
  the window closing or a failure ends the capture and returns the window. App windows stay
  parked between captures as described above. In either case the display is removed
  once the window list shows the window off it (at most half a second), so macOS never chooses
  where it lands. Stop signals are held from before the window moves, so one can't end the process
  with the window away. The Host waits 2 s for a capture to end after its `stop` (`LINGER`), 5 s
  for one with a display, before it gives up on it; a virtual-display capture needs about a second.
  Nothing kills one capture: under `serve` a stop signal or stdin's EOF puts every window back first.
- **A killed helper** (SIGKILL, a crash, the Host's own exit) can't put its windows back. macOS
  removes the displays with the process and moves their windows to a real display. Each staging writes the way home to
  `$TMPDIR/weave-screen/staged-<window>.json` before the window moves (updated with the size the
  window took) and removes it once the window is back. The next `--virtual-display` run puts back
  every window whose record's helper process is no longer running and which still has the size it was given
  (one the person has moved or sized since is theirs), then removes the record.
- **Where the display goes.** A new display joins the arrangement: macOS put it against the right
  edge of the main display, where the pointer walks onto it. The helper moves it (`CGConfigureDisplayOrigin`,
  `.forSession`, so never saved in the person's display preferences) diagonal to a corner of the
  real displays, touching them at one point only: macOS snaps a display that touches nothing back
  against the others (measured), so one point is the least contact it allows. Bottom corners first,
  since the menu bar's ends are aimed at; then the corner farthest from the main display's centre
  (`VirtualLayout.corner`). If a rearrangement breaks this contact or leaves a shared edge,
  the window returns to its original display. The helper leaves the system-wide display fade
  alone and never warps the pointer. A person may still move it across the shared corner.
- **Locked.** No display is made while the session's screen is locked or the session is off the
  console: one made then (by a probe, 2026-11-15) joined the lock screen's display set and stayed
  online after its process had exited.

## Low overhead, and how

- **Only changed frames are encoded.** ScreenCaptureKit delivers a frame when the window changes;
  a frame whose `SCStreamFrameInfo.status` is idle, blank or suspended never reaches the encoder.
  There is no timer re-encoding frames and no periodic keyframe: `MaxKeyFrameInterval` is
  `Int32.max` and `MaxKeyFrameIntervalDuration` 0, so keyframes come at the start, on request,
  after a format change and after back-pressure drops.
- **What a still window still costs.** Measured on macOS 27.2: ScreenCaptureKit sends about a
  second of frames at the full rate when a stream starts (and so after each resize), then, for a
  window that doesn't change, a pair of frames about once a second marked complete with the whole
  window dirty and pixel-identical to the last. Each pair is encoded as two deltas of about 200
  bytes. Telling them apart would mean reading every frame's pixels, which costs more in motion
  than it saves at rest, so they are encoded.
- **Zero copy.** The capture's IOSurface-backed `CVPixelBuffer` goes to
  `VTCompressionSessionEncodeFrame` as it came: no copy and no conversion on the CPU. The capture
  is 4:2:0 biplanar (`420v`), Apple's advice for encoding, so the conversion from the window
  server's BGRA happens once, on the GPU, inside ScreenCaptureKit.
- **Colour.** Video range, chosen over full range because every decoder, WebCodecs among them,
  reads it the same way. ScreenCaptureKit converts to sRGB with the BT.709 matrix; the encoder
  signals BT.709 primaries and matrix, the sRGB transfer (`iec61966-2-1`) and video range, which
  `ffprobe` reads back from the bitstream. (VideoToolbox's decoder tags its output with a 709
  transfer regardless, so `verify` shows that.)
- **Scaling in hardware.** `SCStreamConfiguration.width`/`height` are the output size, with
  `scalesToFit` and `preservesAspectRatio`, so ScreenCaptureKit scales; nothing scales after.
  `captureResolution` is `.best` when the output is the window's full pixel size.
- **Hardware encoder only.** `RequireHardwareAcceleratedVideoEncoder`, checked again with
  `UsingHardwareAcceleratedVideoEncoder`; when there is none, an `error` EVENT and exit 1, never
  software. Real time, `AllowFrameReordering` off (no B-frames), HEVC Main or H.264 High, and
  `EnableLowLatencyRateControl` asked for first, with a session made without it if VideoToolbox
  refuses (macOS 27.2 grants it for both codecs). No `DataRateLimits`: under low-latency rate
  control a hard byte window drops frames (Sunshine's finding).
- **One frame in flight.** A frame goes into VideoToolbox only when the last came back; one that
  arrives meanwhile waits in a one-slot mailbox where a newer frame replaces it. At most three
  capture surfaces are held (in the encoder, waiting, and the last one kept for keyframe requests),
  and `queueDepth` is 5, so the pool always has two to deliver into.
- **Stalled encoding.** Each admitted frame has five seconds to return. One delayed check
  runs outside the encoder queue and follows the current frame's deadline. Replacing a
  waiting frame cannot extend it. If the deadline expires, the helper revokes buffered
  frames, stops that capture and releases control. A still picture has no deadline.
  Teardown queues disposal of the hardware session without waiting for a stuck driver.
- **Window lifetime.** The window's size comes with
  each frame (`contentRect` over `contentScale`, and `scaleFactor`); its title is read from the
  window server at most once a second, after a frame. When a window closes,
  ScreenCaptureKit on macOS 27.2 neither stops the stream nor sends a stopped frame (measured), and
  without Accessibility there's no notification of a closed window. So a timer asks the window
  server about that one window every two seconds, with a second's leeway. When the window's app
  quits, the stream does end at once and `closed` follows within a frame's time. A window that
  is only ordered out (hidden, not destroyed) still exists, and isn't reported closed: its stream
  goes quiet.
- **`minimumFrameInterval`** is `1/fps`.
- **Back-pressure.** At most two FRAMEs wait to be written. One that finds them both waiting is
  dropped, and then every delta until a keyframe. The keyframe is asked for once the queue has
  drained, so it isn't dropped behind the backlog (Sill's rule, "drop frames before queuing them").
  The pipe's own kernel buffer (up to 64 KB on macOS) sits outside this and holds about a second
  of a 1280×864 stream in motion, so the Host should read stdout promptly. FORMAT and EVENT frames
  are never dropped.

## What it costs, measured

On this MacBook Air (Apple silicon, macOS 27.2), with a test window, `--stats`:

- **Still**, 1280×864 HEVC: 1 to 4 frames a second (the pairs above), ~200 bytes each, 2 to 7 ms
  of this process's CPU a second (under 1 % of a core), and about 19 ms a second in its
  `VTEncoderXPCService`. A real app's window (Linear, 2270×1518) behaved the same.
- **60 fps motion**, 1280×864 HEVC: 57 to 58 fps encoded, 6 to 10 ms per encode, 110 to 150 ms of
  CPU a second in this process (about 2 ms a frame), plus 80 to 90 ms a second in the
  `VTEncoderXPCService` instance VideoToolbox starts for it. Capture alone is about 33 ms a
  second; encoding adds about 1 ms of user and 1 ms of system time a frame in this process, in
  VideoToolbox's client (an XPC message and a Mach port for the surface per frame). Low-latency
  and standard rate control cost the same. H.264 costs the same.
- **60 fps motion, 2940×1846 HEVC** (a 1470×923-point window at 2x): 57 to 58 fps, 17 ms per
  encode, and the same CPU as at 1280×864: the per-frame cost doesn't grow with the picture, as
  nothing touches the pixels on the CPU. Boxed to 1280×802, 8 to 12 ms per encode. With one frame
  in flight, an encode near 17 ms is the ceiling for 60 fps.
- WindowServer's CPU rose by roughly 80 ms a second while a 60 fps window was captured, against
  the same window uncaptured; the whole machine's other work makes this a rough figure.
- The first second of any stream costs more (about 120 ms of CPU): process start, ScreenCaptureKit
  setup, the encoder session, and the start burst above.

## Input

`InputPoster.swift` posts each event to the window's app with `CGEvent.postToPid`, never to the
system's event stream (no `.cghidEventTap`, no `CGWarpMouseCursorPosition`): the person's pointer
doesn't move, the window isn't raised, the app doesn't become the front app, and the person's
keyboard stays where it was. Measured on macOS 27.2 against a test window (an `NSTextView`, a
custom view, a WebKit view), Chrome (a profile of its own) and the same windows on a virtual
display; with the test window in front, behind another app's window, and its app not active:

| Method | Reaches the window | Notes |
| --- | --- | --- |
| `CGEvent` to the pid, location only | no | arrives with no window; AppKit drops it |
| + `mouseEventWindowUnderMousePointer` fields | no | the same |
| + the window number (field 51) | yes, at its corner | AppKit takes the point in the window from a field of its own |
| an `NSEvent` made for the window's number, as its `cgEvent` | yes, at the point | used for every event here |
| scroll: that event retyped `.scrollWheel` | yes, active or not | |
| keys and text: `NSEvent.keyEvent` for the window | yes, active or not | to its first responder |
| clicks in an inactive app | only in views that take a first click | `NSTextView` and WebKit drop it: it would make the window key; Chrome's pages take it |
| `appKitDefined` `applicationActivated` to the pid, then a press outside the frame | every click, drag, double click, right click | AppKit's own state: front app, menu bar and keyboard stay the person's |
| `AXUIElementCopyElementAtPosition` | no | finds what is on top there, nothing for a covered window |
| `AXUIElementPostKeyboardEvent` | no | says success, nothing arrives (it may go to the front app; not used again) |
| SkyLight's make-key record (`SLPSPostEventRecordTo`, as window managers use it) | no | the test app quit, twice; private API, not used |

So:

- **Every event is made as an `NSEvent`** for the window's number and turned into a `CGEvent`.
  AppKit's conversion turns the location it is given into the window's from its top left against
  a height it chooses (the main display's); `mouseEvent` reads that back from a probe event
  rather than assume it, and an event that doesn't come out where asked turns input off with an
  `input` EVENT rather than click somewhere else. The event's global location is then the
  window-relative point, which AppKit, WebKit and Chrome ignore in favour of the window's.
- **Before a press, a key or text** the app is told it is active (`applicationActivated`, posted
  to it alone) and the window is made its key window by a press 40 points outside its frame,
  which no view takes. Do this once per activation, since Accessibility can't say whether a window is key
  in an app only AppKit thinks active (the window's `AXFocused` stays false; the app's
  `AXFocusedWindow` names the window it last had). An app that is the person's front app is left
  active, and its window made key only when `AXFocusedWindow` names another.
- **The app is told it is inactive again** 0.25 s after the Block loses focus, 5 s after the last
  input while it doesn't hold focus, and when the capture stops (`applicationDeactivated`), never
  when the person has made it the front app meanwhile (`GetFrontProcess`, which answers for now;
  the workspace's answer needs a run loop). AppKit handles activation ahead of input already
  waiting, so a deactivation sent at once overtook a key sent just before it (measured); hence
  the delay. While a Block holds focus its window's app thinks itself active: it draws its window
  as active, and a WebKit page keeps its focused field.
- **Text** goes a character at a time, each a key down and up carrying it. A character a US
  keyboard types comes with that key's code (and shift), so an app that reads the key, as a
  terminal does, sees the one that types it; any other comes with key code 0 and its own
  characters. A line break is Return and a tab Tab. Keys by `code` take their characters from the
  person's keyboard layout.
- **Scroll** is continuous (pixel) scrolling, sub-point remainders carried to the next.
- **Permission.** Check `AXIsProcessTrusted()` and `CGPreflightPostEventAccess()` before posting.
  Without permission, `{"type":"input","available":false,"reason"}` indicates input is
  dropped; the capture goes on. Run from a terminal, it is the terminal's grant.
- **What doesn't work:** a covered Chrome window renders nothing, so its scroll waits until it's
  shown. Single-window captures omit menus and popovers that have separate windows. A whole
  desktop can show them. Input to menus and popovers is unsupported. Apps that read only HID events (games, Blender) were not
  tried, and are reported elsewhere not to take posted events. A terminal (Ghostty, an instance of
  its own) opened no window when started in the background, so a terminal was not tried; an
  `NSTextView` stands for an editor.

## Known problems

- **Another process of the same file still cuts the helper's captures** ("Serving"): a developer
  running the installed `weave-screen list` or `capture` beside the Host, or a Host restarted while
  its old helper is still putting windows back, and the old one's exit lands beside the new one's
  captures.
- **A blocked system call** can outlive a capture. A stuck VideoToolbox queue no longer holds
  up returning windows or telling the viewer. If the driver never returns, that queue and
  its outstanding frame can remain until the helper exits. The Host still has a bounded
  wait for capture shutdown (2 s, 5 s with a display).
- **Still windows weren't still** on 2026-11-16: a test window that draws once, and a plain label
  window, were captured at 20 to 58 frames a second, each marked wholly dirty, not the pairs a
  second measured before. On the local path each costs a Mach message; on the decoded path an
  encode and a decode.

## Deliberately left out

- **Sharing an existing display.** No accepted command chooses a real screen. The single-window
  modes capture one window, so separate menus and popovers fall outside that window's picture.
- **Input beyond managed windows.** No input to other windows, menus or the menu bar. No
  key repeat of its own (the client sends repeats); no pressure, no gestures but scrolling.
- **Audio, the cursor** (`showsCursor` is off; a pointer moving over the window makes no frames),
  thumbnails in `list`, dirty-rectangle coding, several sizes of one window at once.
- **Automatic encoder replacement.** Reopening a failed view starts a new capture. The helper
  leaves that choice to the person after an encoder timeout.
- **Linux.** It is a macOS program; the Host should say it has no screens elsewhere.
