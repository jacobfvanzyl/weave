# Screen helper

Read the [root guide](../AGENTS.md). This macOS 14+ Swift package uses
ScreenCaptureKit and VideoToolbox with Apple frameworks only. Read
[the Host guide](../host/AGENTS.md) for stream ownership.

## Serving

- The Host runs one `weave-screen serve`. Never run another invocation
  of the same binary, even via a hard link or symlink, including `list`.
  Use a separate build for isolated tests. A second process exiting can
  interrupt every capture. Use `weave screens permissions` for status.
  Only an explicit local `--request` may prompt for permissions.
- Read [the wire contract](docs/protocol.md) for framing, capture lifetime,
  reservations and release. Start view-only. Keep a Session's App window
  parked on viewer disconnect. Restore on release. Preserve bounded
  queues, per-capture back-pressure and independent teardown.
- Read [display rules](docs/displays.md) for IOSurfaces, generation checks,
  restore, lock and virtual screens. A desktop shares the Mac login and
  offers no isolation. Exclude Weave and the helper. Never share a real
  display. Keep private API checks in `VirtualDisplay.swift` and fail closed
  when required APIs are unavailable.
- See [encoding and measurements](docs/encoding.md) for deadlines, scaling,
  hardware requirements and historical results. Keep live tests separate.
  Read [live tests and installation](docs/testing.md) before running them.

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

## Input

Require explicit control and Accessibility permission. Preserve local focus
and the real pointer. Post events to the managed window’s process only. Preserve the control
lease and reset pressed keys and buttons on control loss. See the
[input contract](docs/input.md) for coordinate transforms and focus.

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
