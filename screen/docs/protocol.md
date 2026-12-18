# Capture protocol and the serving process

Paths are relative to screen/ unless marked as repository commands.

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
