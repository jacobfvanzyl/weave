# Mac builds, installation and terminal rendering

Paths and commands use the app directory as their starting point.

The Mac app is `src-tauri/` around the same page. `bun run mac:dev` starts Vite (`bun run dev`)
and opens the app on it, rebuilding the core when its Rust changes; the page reloads as you edit,
and the core closes the page's connections when it does. It reaches the installed Host on this
Mac (`~/.local/state/weave/daemon/daemon.sock`, or `$WEAVE_DAEMON_DIR`'s) and the Dispatcher the
computer is paired with: the person's own, so be careful what a dev build does there. Until the
computer is paired, it shows the pairing screen, which takes the link or URL and code from `weave
pair`, as `weave dispatcher connect` does. `bun run mac:test` needs `(cd .. && cargo build -p
weave-cli)` first, or its relay test skips. Its build goes beside the workspace's, never in it:
its own `src-tauri/target/` and `Cargo.lock`, the toolchain and `clippy.toml` from the repository
root.

For [Mac folder sync](../../cloud/README.md#sync-a-mac-folder), run
`bun run mac:install --with-projects --open` in `app/`. This needs the
team's Apple Development identity and read access to the pinned private
PandoFS repository. It installs the signed app, `~/.local/bin/weave` and
`~/.local/bin/weave-sync-engine`. It leaves running Host processes alone.
Only an explicit **Start two-way sync** registers a per-folder login item.
An ordinary app installation leaves those command-line tools as they were.

`bun run mac:install` signs with the Apple Development identity of the iOS app's team, or ad hoc
(`WEAVE_SIGNING_IDENTITY` names another), and isn't notarized; the app doesn't update itself, so
install again after pulling. Keep `bundle.macOS.minimumSystemVersion` at 11.0: `tauri build` sets
`MACOSX_DEPLOYMENT_TARGET` from it, and on macOS 27.2 (2026-11-10) proc-macro libraries linked
for 12.0 or later come out corrupt (`mis-aligned LINKEDIT string pool`), so the build fails
finding `serde_derive` and the like. Cargo doesn't rebuild them when only that variable changes:
after a build with another target, `cargo clean --release --manifest-path src-tauri/Cargo.toml`.

Terminals are drawn in the page (WVE-205), here and on the iPad and iPhone: libghostty-vt in WebAssembly on a canvas,
from the holder's Ghostty pin, so it decodes the holder's snapshots. `bun run ghostty:web` builds
the module (`mac:dev` and `mac:install` run it first; its first run fetches Ghostty and the pinned
Zig, as the holder's build does), and a build of the page without it says a terminal has nothing
to draw with. Tests of the module and the stream skip without it. The page opens a WebSocket per
terminal at an address the core offers once (`terminal_stream`), and the core passes it through
to the Host's stream, on this Mac's `terminals.sock` or through the Dispatcher; the page never
reaches the Dispatcher's WebSocket itself. ⌘ keys are the app's. Option types the layout's
characters. ⌘-click opens a link. With a terminal focused on the Mac, ⌘⌥=, ⌘⌥− and ⌘⌥0
size terminal text independently of View zoom. `bun run mac:terminal-check` runs the
built app (`bun run tauri build --bundles app`) on a dev Host's terminal, with the debug `weave`
and holder built, and puts pictures of the canvas and its measurements in
`/Volumes/External/Build/weave-mac-terminal-check`. Its window comes to the front while it runs.
Use `bun run mac:terminal-check -- --isolated` to run in a disposable shell and a fresh output
directory. This checks in-place updates with generated output and skips the system clipboard.
The original check runs `top` or `htop` and replaces the system clipboard, restoring only its
text. Use that check only when those effects are intended.
The module and fonts are in every build of the page that has them, the iPad's too, about 10 MB.
A browser alone draws no terminals. The menu bar's Session, Tab, Block, Go and View menus are
the app's commands, which the page tells the core when it starts (`set_menu`), with their keys
(`src/app/commands.ts`): ⌘D and ⌘⇧D split, ⌘W closes the Block with the keyboard, ⌘T a new tab's first Block, ⌘⇧[
and ⌘⇧] the tabs, ⌘⌥ and an arrow the Block that way, ⌘⇧↩ zooms a Block, ⌘N the native Thread picker, ⌘⇧N a terminal, ⌘K
the palette. On the iPad and in a browser the page handles shortcuts and keeps ⌘=, ⌘− and ⌘0 for terminal text.

On Mac, View → Zoom In (⌘= or ⌘+), Zoom Out (⌘−) and Actual Size (⌘0) scale the main webview,
including dialogs and pairing (WVE-296). The menu handles these keys except +, which WebKit hears.
`src/mac/zoom.ts` keeps the step on the device. The title row leaves room for the fixed native
buttons at every scale. Window → Zoom still resizes the window. To verify the menu, keyboard,
relaunch and rendering, run the [Mac check](../scripts/thread-parity/README.md#check-weave-on-mac).
Closing the window (its red button) hides it. Enabled alerts keep coming.
A click reopens the corresponding item or thread.
Use `weave://thread/native/<thread>` for a native Thread. For older Host
links the first segment is the Host ID. `weave://pair-dispatcher?…` offers a pairing
once the app is installed. A `weave://search?q=…` URL opens a work search only. Keep outside
text out of command matching and drop the request during pairing or an existing dialog.
**Copy search link** in the palette’s filter menu copies the query, never the matching data.
**Pin search to Home** stores a chosen work query with this Dispatcher's other local pins.
Recompute its count from the same matches the palette shows. Leave search history and
command queries out of storage. Opening a pin is a search, never command execution.

The window has no title bar of its own (Tauri's overlay style, `src-tauri/src/lib.rs`): the page's
top rails are its title row, as Rex's are. The traffic lights sit over the leftmost of them, the
list's or, while it's hidden, the Session's, which leaves them `--traffic-lights-width`
(`src/styles.css`, with their place, `TRAFFIC_LIGHTS`, in `lib.rs`), and a rail's empty parts drag
the window and zoom it on a double click (`dragsWindow` in `src/app/platform.ts`, Tauri's
`data-tauri-drag-region`, with the `core:window:allow-start-dragging` permission). A terminal
check's window keeps its title bar.
