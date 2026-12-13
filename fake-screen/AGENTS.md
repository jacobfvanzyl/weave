# fake-screen

A fake `weave-screen` (`weave-fake-screen`) for tests: it keeps the serving helper's contract
(`../host/src/screens/mod.rs`) with made-up windows and frames, and needs no Screen Recording, so
the Host's screens are tested anywhere. Read the root `AGENTS.md` first. Tests build it with cargo,
as they build `weave-holder`, and give it to the Host as its `ScreenHelper`.

It runs as `serve`, as the real helper does under the Host: one process, each capture on a thread
of its own, its frames after the capture's id and an END when it's over, and a REPLY to each
`list`, `permissions`, `keepWindow` and `releaseWindow` request. On stdin's EOF it tells every
capture to stop, waits for them all, restores the parked windows and exits 0.

`WEAVE_FAKE_SCREEN_DIR` names a directory it logs to and takes orders from:

- `permissions` reads `denied` and `noaccessibility` from that directory. Only an explicit
  `allowPrompt: true` writes `prompt` to `serve.log`. All other checks write `permissions`.
  No permission operation calls the OS. A file `old-helper` silently ignores the request,
  simulating the original prototype. A file `invalid-permissions` sends a malformed reply.
  The Host must issue no listing, capture or prompt in response to either fault.
  `no-app-windows` omits the optional `appWindows: true` permission reply field.
- `list` gives windows 1 (`Notes`), 2 (`Flood`) and 3 (`Stubborn`), 800×600 points at 2x; with
  a file `denied` there it replies `{"code": 3}`, as without Screen Recording, and a `start` ends
  with status 3. `bad-list` omits the windows field. `same-app` gives every window owner 4001.
- `app_windows.rs` keeps assignments without starting captures. The fake logs `keepWindow`
  and `releaseWindow` with window, pid and binding in `serve.log`, and `restored <window>`
  for each one still parked at EOF. Releases must match exactly. For a kept window, `list`
  gives its binding and `start` requires that binding and `virtualDisplay: true`.
  `<window>.changed` changes the pid and `<window>.close` removes the window from the list.
  `<window>.nobinding` hides its binding. `<window>.delaykeep` postpones the reply to a move
  and `<window>.latekeep` postpones the move itself until the file goes away, even if the
  first release already arrived. `<window>.rejectkeep` refuses the move, `<window>.badkeep`
  moves it but gives an invalid reply, and `<window>.rejectrelease` refuses the restore.
  `<window>.delayrelease` removes the binding from the list immediately but holds the
  restore acknowledgement until the file goes away, as while the Mac returns its frame.
- Individual windows require their listed pid (4001 through 4003). A missing or mismatched
  owner ends the capture with status 4. Window 0 requires `virtualDisplay` and both dimensions.
  Its `desktop` event lists the windows managed by `bring` and `restore`, starting empty.
  A bring for a stale owner reports a command error and leaves the list unchanged.
- `start` of an unknown window ends with status 4, and one whose options don't go together (a
  `virtualDisplay` without both sides, a `scale` without it or out of 1 to 4, `"encode": false`
  without `surfaces`) with 2. Otherwise it sends a `window` event, a FORMAT at the size it was
  given, a keyframe and three deltas, each frame's timestamp its number, counting up from 0.
  Window 2 then sends 300 deltas of 64 KiB, a millisecond apart. It answers `keyframe` with a
  keyframe and `resize` with a FORMAT at the new size and a keyframe, and ends on `stop` or when
  stdin closes, but for window 3, which never does.
- `virtualDisplay` sends a `display` event before the FORMAT, as if the window were on a display
  of its own the size of the box below a 30-point menu bar, at 2x unless the scale is under 1.5,
  then a `window` event with the window's size in points; and again with each `resize`, taking
  its `scale`. With a file `<window>.fallback` it says once, at the start, that the window stays
  where it is (`"virtual": false` and a reason), and goes on capturing. Files `0.nodisplay`,
  `0.badid` and `0.replaced` simulate an absent display event, zero id and an unexpected
  replacement on resize. The Host must refuse all four faults on the dedicated desktop.
- `0.staleinput` reports the previous generation as ready after a desktop resize. `0.ready`
  reports availability for the current generation. `0.geometry` sends a display geometry
  change from the Mac without any client resizing first.
- `0.apps` enables the optional desktop app picker. The fake offers a synthetic Notes id
  per viewer and listing. Opening it once adds window 1. No app runs. Without this file
  the fake behaves like a helper predating the picker. `0.badapps` sends an invalid name,
  `0.pendingapps` withholds the list, `0.pendingopen` withholds a launch result,
  and `0.appfailure` reports a failed open.
  `0.dropinput` withdraws the capability and `0.ready` reports it again if permitted.
- It says whether input reaches the window in an `input` event after the `window` event (and the
  `surfaces` event, if any): `{"available": true}`, or with a file `<window>.noinput`, `false` and a
  reason. Empty desktops also report unavailable. A file `<window>.dropinput` revokes
  control mid-stream. Input lines (`pointer`, `scroll`, `key`, `text`, `focus`) are only logged.
- A file `<window>.largeframe` sends one keyframe of 8 MiB. This fills the write buffer
  of a viewer that leaves its socket open without reading from it.
- `surfaces` sends a `surfaces` event with a synthetic capability scoped to this process and
  capture. A file `<window>.badservice` substitutes an invalid name. A file
  `<window>.nosurfaces` reports an error instead. The fake never registers a Mach service.
  `"encode": false` sends no FORMAT or frames, and answers neither `keyframe` nor `resize` with
  them, until `{"type": "encode", "on": true}` brings a FORMAT and a keyframe; `"on": false` stops
  them again.
- Each capture appends what happens to `<window>.log`: `start <pid> <width>x<height> <codec>`
  (the serving process's pid), then ` display`, ` scale <n>` and ` no-encode` when it was given
  those, each command it is sent, without its `capture` field (`stdin {…}`), `eof` when stdin
  closed, `lingering`, and `exit <status>`. The process appends to `serve.log`: `serve <pid>`,
  `list` for each listing, `eof`, `die` and `exit 0`.
- A file `<window>.exit` makes that capture report an error and end with status 1;
  `<window>.close` makes it say the window closed and end with 0; `<window>.linger` makes it take 3
  seconds to end on `stop` or EOF, as a capture putting a window back from its own display does,
  while the others go on. A file `die` makes the whole process exit at once with status 9, sending
  nothing more, as a crash would; it removes the file as it goes, so the next one lives.
