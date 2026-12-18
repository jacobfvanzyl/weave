# Live tests, private APIs and installation

Paths are relative to screen/ unless marked as repository commands.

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
