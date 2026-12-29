# Rex Rust Client Zero · WVE-384

**Keep the adapter experimental until the Rust run passes.** The desktop Rex
route and existing Ghostty renderer worked together again on both hosts. The
external build volume was unmounted on 29 December 2026, so the live evidence
below uses the [WVE-383 TypeScript reference](../app/rex-zero/README.md) at
`6f611635`. No Rust build, Rust test, Clippy or live Rust interoperability
result is claimed.

## Reproduce

Use the repository's Rust 1.95, Node 24, a running local Rex server, the
app's installed dependencies, Playwright Chromium and the generated Ghostty
assets described in [WVE-383](../app/rex-zero/README.md). The Mac server
must already know the native `t3-cloud` host for `--cloud`. Keep the existing
Rex server and installed app. This directory has its own workspace and lockfile.

Run from the repository root. The first group needs no Cargo build.

```sh
node --test app/rex-zero/check.ts rex-rust-zero/tests/ghostty.mjs
node rex-rust-zero/demo.mjs --reference --check --cloud
# With one stock Mac Rex.app connected and Remote Control already available
node rex-rust-zero/demo.mjs --reference --check --cloud --stock
```

For Rust, first confirm that `mount | grep /Volumes/External` prints the
mounted disk. Stop if absent. Keep the configured Cargo build directory.
The guarded sequence builds only this independent crate.

```sh
(
  set -e
  mount | grep /Volumes/External
  cd rex-rust-zero
  cargo fmt --check
  cargo test --locked
  cargo clippy --locked --all-targets -- -D warnings
  cargo build --locked
  node demo.mjs --check --cloud
  node demo.mjs --check --cloud --stock
)
```

Run `node rex-rust-zero/demo.mjs --cloud` for an interactive window.
Omit `--cloud` for local only. Use `--binary /absolute/path/to/rex-rust-zero`
for a different Rust artifact. A missing executable stops the demo before it
creates a Session. There is no automatic TypeScript fallback.

The demo creates an explicitly named Session with history disabled in its
disposable Bash shells. It prints the full Session ID. Select that Session
in Rex.app for manual comparisons. **Closing the demo ends those shells.**
Cleanup checks the ID, original label and Block membership before killing
the Session, then verifies its absence. It preserves renamed Sessions and
Sessions with unfamiliar Blocks. If killed abruptly, inspect the printed
ID with `rex session inspect SESSION --json` before removing any leftovers.

The automated run uses a second WVE-383 viewer unless `--stock` is set.
`--stock --check --cloud` switches Rex.app between the two disposable tabs,
checks its ownership via the server, then targets the Session and Block with
the app's `pane.send_key` action. It leaves Rex.app running. Do not interact
with those tabs during the test. No settings or pairing changes are necessary.

## Findings on the Mac

The last stock run used `--reference --check --cloud --stock`. Mac Rex.app
1.0.2 ran alongside the reference in headless Chromium. The local server
was 1.1.0-preview.2 at API 64. The existing native Rex host reported API 65.
Both Blocks belonged to the same local Session. Only the Mac server spoke
to the remote host through its existing route.

| Observed with the TypeScript reference | Mac | t3-cloud |
| --- | --- | --- |
| OS and same shell PID after reconnect | Darwin 4170 | Linux 565080 |
| Initial, resize, stock, reclaimed grid in columns × rows | 105 × 30 → 116 × 35 → 121 × 43 → 116 × 35 | 105 × 30 → 116 × 35 → 121 × 43 → 116 × 35 |
| Bash read followed immediately by 36 characters and Enter | Exact result once | Exact result once |
| Stock x, then input from the first viewer | Passed | Passed |
| Wheel changed visible rows, row 3 of 1,800 found after reconnect | Passed | Passed |
| Offline output, PID, incremented variable and original result after fresh snapshot | Passed | Passed |
| Echoed command interrupted before Enter, submitted with one Enter after reconnect | Passed | Passed |

Each check used the existing Ghostty canvas, keyboard encoder and Find.
The harness checked the server's size and owner, Bash's `stty size` and shell
markers independently. Captures are test assertions only. The renderer gets
the actual stream. The offline interval disconnects the tested viewer while
Rex.app can remain open. The test sends an already echoed partial line, so it
does not exercise an acknowledgement lost in transit. The independent
two-reference-viewer run also verified that viewing left the owner alone.
The disposable Sessions were removed.

The three baseline Node tests and [Ghostty test](tests/ghostty.mjs) passed.
The pinned WASM restored a [synthetic snapshot](tests/ghostty-v1.bin), including
history, and rejected a future version, damaged payload and truncation while
preserving the screen. The fixture contains five generated lines. Regenerate
only deliberately with `node rex-rust-zero/tests/ghostty.mjs --write`.
The headless bridge independently checked every live snapshot's v1 FINISH
boundary against the reference client's first matching APC. No live snapshot,
socket address, ticket or resume token is stored.

Locked Cargo metadata resolved, rustfmt parsed the sources and Node syntax
checks passed. [Stream tests](tests/stream.rs) cover arbitrary splits, nonces,
embedded control bytes, the real fixture and envelope limits. The
[duplex peer test](tests/disconnect.rs) drops both WebSockets after the first
write and before its acknowledgement, then checks a new attachment receives
output without resending either line. These Rust tests still need to run.

## Why a small protocol adapter

The installed `rex api describe` schemas for `session.bootstrap`,
`session.view`, `session.own_block`, `data.connect` and
`com.superlogical.terminal.input` and the observed traffic set the target.
The [reference client](../app/rex-zero/rex.ts) negotiates exactly revision 64.

* [rex-client 0.2.1](https://docs.rs/crate/rex-client/0.2.1/source/src/client.rs)
  has useful discovery, view and ownership helpers. Its synchronous control
  client advertises revision 23 and writes via `block.method` and `write`.
  Its [binary handshake](https://docs.rs/crate/rex-client/0.2.1/source/src/data.rs)
  matches the 16-byte ticket and little-endian nonce observed here. Adopting
  its connection would still require changing negotiation, input and streaming.
* [rex-attach](https://github.com/nivox/rex-attach/tree/0923e8d10e0f04271ea7df3735f29c52488900c6/src)
  is a terminal application with an older 10–11 negotiation, native Ghostty,
  and a Rust 1.96 manifest. Its [record framing](https://github.com/nivox/rex-attach/blob/0923e8d10e0f04271ea7df3735f29c52488900c6/src/stream.rs)
  suggested checking FINISH directly. This avoids mistaking a control-like
  sequence inside binary snapshot data for its end.

These are source comparisons. Older revisions may still connect. Neither
client was installed or benchmarked. Reuse Tokio, tungstenite and the
existing Weave renderer. Reconsider a shared Rex crate when it covers this
revision, asynchronous I/O and acknowledged input.

## Embedding and limits

1. Supply a [Route](src/transport.rs) for two authenticated WebSockets.
   Desktop uses `rex whoami --autostart=false --json` and a local Unix socket.
   Socket permissions provide local access. The original route opens both
   channels. The one-use ticket stays in the Rust process.
2. [Discover](src/lib.rs) lists typed Sessions without attaching. Call
   `inspect(&route, session_id)` for hosts and a [typed view](src/model.rs).
   Select an available shell by full Block ID or use the active window's
   focused shell, then the first shell. A missing explicit target fails.
   The Project label filter belongs only to the demo. A product view can
   map stable [Weave Project IDs](../docs/adr/0054-weave-projects.md) to
   resources and keep selection and split layout on the device.
3. Consume the selection with `attach(block_id)`. Run the terminal with a
   new bounded command receiver and event sender. Restore the snapshot
   before sending commands. Apply raw output and server resizes in order.
   The [decoder](src/stream.rs) bounds snapshots at 64 MiB and nonce-tagged
   control messages at 1 MiB. Ghostty validates record contents and CRCs.
   Unknown APC kinds are ignored. Only the matching nonce is intercepted.
4. Fit advertises a preferred size. Input takes ownership before each new
   burst, verifies the owner reply, serializes control requests and splits
   UTF-8 text after each carriage return. Unacknowledged text counts toward
   the 128 KiB queue limit. A byte count means queued by Rex. It cannot prove
   the foreground program consumed the text. The ownership indicator follows
   resize messages and may lag a same-size transfer.
5. Drop both sockets and the command queue together. Reconnect via a new
   selection, new ticket and fresh snapshot. Treat a cancelled or interrupted
   write as uncertain and inspect the shell before retyping. No retry, resume
   token persistence or automatic replay. The [demo binary](src/main.rs)
   converts events to the existing UI contract through a [private pipe](bridge.mjs).
   A Tauri integration can consume the library directly, avoiding Base64 and
   the demo's process per connection.

The Mac-to-cloud route proves desktop composition only. Mobile still needs
an independently authorized network route, trust and revocation, secure
credential storage, lifecycle handling and tests on devices. Keep those
in the route and shell adapters. Avoid exposing the Mac socket to the network.
Before production, run the Rust checks above, exercise version drift, live
layout changes, actual network partitions, slow consumers, repeated ownership
changes, server restarts and physical input. No deployed service, daily app,
production dependency or Project store was changed.
