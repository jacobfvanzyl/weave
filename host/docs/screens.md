# Screen and App Blocks

Screens (WVE-236, WVE-276, ADR 0040) show a window or a dedicated Virtual Desktop. A
single Swift helper (`../screen/`) lists windows, checks permissions and runs all the Host's
captures. The Host starts `weave-screen serve` on demand and keeps it running. On macOS the exit
of another process of the same executable interrupts the helper's ScreenCaptureKit streams.
Never run a second helper for a listing or a permission check.

- `ScreenHelper::find` accepts `WEAVE_SCREEN_HELPER` or looks beside the Host on macOS. On Linux
  only an explicit `weave-fake-screen` path with an existing `WEAVE_FAKE_SCREEN_DIR` enables
  this test fixture. `tests/screens.rs` and `../dispatcher/tests/carry.rs` pass the fake to
  `DaemonConfig.screens` directly. They use no real captures or macOS permission prompts.
- The Host's private owner-checked socket accepts an explicit `screens/permissions` request
  with `allowPrompt: true` from `weave-cli`. All other clients can only inspect permissions.
  Listing, keeping, attaching and opening a stream must never prompt. Screen Recording allows viewing,
  and moving or controlling windows also needs Accessibility.
- Check the same helper's non-prompting permissions response before every listing, ticket,
  stream open or explicit prompt. The original prototype could prompt during a listing.
  A missing or malformed response stops the request with instructions to update the helper.
- `screens/app_windows.rs` keeps a single live assignment per window for `screens_app_windows`.
  Only a person's explicit `screens/keepWindow` after `screens/list` on that connection and
  a saved `weave.app` Block can create it. Check Screen Recording, Accessibility and
  `appWindows: true` in the same helper's permission reply. Older helpers get no new command.
  Match the Session scope, Block id, window, pid and public binding before and after moving it.
  Other windows of the same process can belong to different Sessions. Never expose a keep
  or a release to an agent.
- Lock Sessions before the windows table, then a capture, then the helper. Never hold those
  locks while waiting for a reply. Queue a keep under the lock so a release cannot overtake
  it. A successful layout write or Session removal can only revoke a claim. Revoke pending
  moves too, and never launch a helper for cleanup. A cancelled keep still owns its late
  reply until the matching release has finished. The registration and tickets die with
  that helper. Loading a layout never recreates them.
- `screens/attach` checks the selected window's id and owner pid, which the helper rechecks at
  capture. For a kept window, require its binding, current listing, live assignment and
  saved Block again when issuing and spending a ticket, even to join an existing capture.
  Window 0 names one dedicated Virtual Desktop per Host and cannot have a binding. Both a
  desktop and a kept App view require `ownDisplay`. Only a confirmed virtual display with a
  nonzero, stable id may supply their frames or surfaces. Missing identity, fallback or
  replacement ends the stream. Only an ordinary window may fall back to capture in place.
- `streams.rs` serves the terminal and screen WebSocket subprotocols on `terminals.sock`.
  `tickets.rs` binds a short-lived, single-use ticket to a local stream or the requesting
  paired device. Only a local screen stream can receive a Mach surface service. Validate its
  helper pid, capture id when present and 32 lowercase hex digits. Keep the capability out of
  diagnostics, session documents and carried streams.
- `screens/serving.rs` routes the helper's frames to requests and captures by id. On helper
  death it fails pending requests and ends all captures. `screens/capture.rs` shares each
  capture among its viewers, starting on the first and stopping on the last. Reserve a closing
  desktop or App capture until END or process death. The last App viewer leaves the window
  parked without input, control, stream, capture or encoder. Removing its Block returns it.
  A dropped stream leaves via `Attached` even on cancellation.
- A stream's `Outbox` queues the latest display, format and input state for a joining viewer.
  Also replay desktop membership, without transient errors. A slow viewer drops video up to the
  next keyframe and asks for one when drained. Coalesce requests with `KEYFRAME_RETRY`. The
  latest viewer to open or resize sets `Fit`. An `inputOnly` stream joins at the current size.
  Captures encode only while a viewer needs encoded video, including the fallback when the
  helper cannot supply surfaces. A viewer that loses its native layer can request a
  `keyframe` to switch just that viewer to encoded frames. Bound every write, including
  the opening response, so a suspended viewer cannot keep a desktop alive indefinitely.
- Viewing starts with no control. The Host forwards only validated input from the stream
  that explicitly focused the capture while input was available. Release the helper's held
  buttons and keys on blur, transfer, loss of permission, disconnect and desktop changes.
  Acknowledge focus and report involuntary loss with `control` only to that viewer. Other
  viewers see only the shared `input` availability, as the helper reported it.
  On a desktop resize, increment the helper's `generation`, disable input and ignore earlier
  readiness events. Restoring availability never restores a viewer's control.
  Moving a window to the desktop and returning managed windows are separate explicit commands.
