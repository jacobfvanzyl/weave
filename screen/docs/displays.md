# Local surfaces and virtual displays

Paths are relative to screen/ unless marked as repository commands.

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
