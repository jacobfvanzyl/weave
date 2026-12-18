# Code ownership and controller boundaries

Paths and commands use the app directory as their starting point.

| Path | Owns |
| --- | --- |
| `src/app` | The controller seam (`app-controller.ts`), the platform seam beside it (`platform.ts`: what differs between the Mac, the iPad and iPhone, and a browser; keep Tauri's imports on the shell's side of it, in `src/mac`, so a browser stays a shell of its own), the commands and their keys (`commands.ts`), what this device chose last when it started something (`last-choices.ts`), which of the sidebar's views it shows and which headings it collapsed (`sidebar-view.ts`), what the app works out from the listed threads (`thread-list.ts`), read state (`thread-read-state.ts`), the mock and Host controllers, and hooks. |
| `src/session` | Pure layout operations, per-device views, Session and Project lists. The Host owns saved layouts. A Thread can have multiple views and no Session. |
| `src/host` | Connections, pairing, generated protocol types, Host store and Dispatcher routes. Keep native resources attached to the correct view. |
| `src/chat` | `native-transcript.ts` maps ordered entries, partial text and separately authorized content into the shared conversation model. `acp-transcript.ts` retains its original filename for this model and historical fixtures. Live views use `chat-pane.tsx` and `timeline.ts` in both modes. Keep the answer visible when work folds. Preserve steers, errors, decisions and the original position of each Visual. Expanded work and revision selection belong to the view. |
| `src/components` | App shell, lists, tabs, dialogs, Block controls and palette. Route keyboard actions to the focused Block. Preserve access to overflow actions on narrow layouts. |
| `src/lib/message-scroller` | The transcript's scroller, shadcn/ui's `MessageScroller` kept as the app's own (WVE-235): it holds a turn in the frame its content resizes, glides to follow a reply, and brings a turn back to the top as it folds. Its `README.md` says what weave changed from upstream; carry later upstream changes over by hand. |
| `src/markdown` | What agent Markdown renders as beyond Streamdown's defaults (WVE-122), kept inert: no script, no fetch, no navigation without consent. `MessageResponse` (`src/components/ai-elements/message.tsx`) puts it together. |
| `src/screen` | Screen Block video, letterboxing, local surface placement and scoped input. `src/components/session/screen-block.tsx` owns the UI. `src-tauri/src/layers` draws this Mac's surfaces. Test a paired stream with `weave-fake-screen` and avoid listing the person's windows. |
| `src/terminal` | Terminals (WVE-153): what the app shows of a terminal, the states one on screen goes through, and the font size this device keeps (`terminals.ts`). A terminal's name follows what's in it (its title, else the command running, else its directory), so the app renames none and shows no `label`. A terminal's Block is in `src/components/session/blocks.tsx`. |
| `src/terminal/web` | The terminal, drawn in the page (WVE-205): libghostty-vt in WebAssembly (`core.ts`, whose struct offsets are `wasm/terminal.c`'s), the stream as the page speaks it (`stream.ts`), the canvas with its keyboard, mouse, touch, selection and links (`view.ts`, `keys.ts`, `links.ts`; a tap brings a software keyboard, which WebKit gives only to a field focused in the tap's own click, a drag scrolls and glides, a hold selects a word, and the keys a software keyboard lacks are a bar under the terminal, in `blocks.tsx`, whose taps leave the keyboard where it is), the module and fonts every terminal shares (`runtime.ts`), and the hook that keeps a view attached (`use-web-terminal.ts`). `generated/` is built and ignored. A frame's arrays are views of the module's memory: read them before the next call on any terminal. |
| `wasm/terminal.c` | What sits between libghostty-vt and the page, in the same WebAssembly module: a screen restored, written and read back as rows of cells, and keys, the mouse and pastes encoded by the modes the screen is in. No libc and no imports. |
| `scripts/ios.ts` | Builds the iPad's and iPhone's app with Tauri, and installs it on a device or in a simulator. |
| `scripts/dev-stack.ts` | A dev Dispatcher with a dev Host joined to it, to pair a simulator or `mac:dev` with by hand. |
| `src/mac` | The shell's side (ADR 0032, ADR 0033), the Mac's and the iPad's and iPhone's: the connections the core relays, its routes and the pairing, which on the Mac it shares with the CLI (`routes.ts`, with `onMac` and `onIos`), `weave://` links, and on the Mac the menu bar, which lists the app's commands, and notifications (`shell.ts`, `notices.ts`, and `notify.ts` for a terminal's program's), and the page the terminal check opens (`terminal-check.tsx`). |
| `src-tauri` | The Tauri shell, for the Mac and, built for iOS, the iPad and iPhone (`gen/apple` is the Xcode project `tauri ios init` made, kept in the repository; `Info.ios.plist` adds to its Info.plist): its Rust core (`src/core.rs`: this Mac's Host on its socket, the Dispatcher with `weave-host-client`, pairing), the relay to the page (`src/relay.rs`), terminals' streams, which the page opens as WebSockets on a loopback port and the core passes through to the Host's (`src/terminals.rs`), the Mac's menu bar, with the commands the page tells it (`src/menu.rs`), the window, links, notifications and the clipboard (`src/lib.rs`, where what's the Mac's alone is under `cfg(desktop)` and a device's under `cfg(mobile)`: no menu, no socket to a Host of its own, and which device it is told to the page before it loads), and the terminal check's files (`src/check.rs`). A crate of its own, outside the repository's Cargo workspace, with its own lockfile and `target/`. `tests/relay.rs` runs the core against a dev Host and a dev Dispatcher, terminals' streams included when the holder is built. |
| `scripts/mac.ts` | Builds the Mac app in release, signs it, and installs it in `~/Applications`. |
| `scripts/mac-terminal-check.ts` | Runs the built Mac app on one terminal of a dev Host and checks what it draws and how fast. |
| `scripts/ghostty.ts` | Builds libghostty-vt for wasm32 at the holder's Ghostty pin (`../holder/ghostty.toml`), once per pin, links `wasm/terminal.c` with it, and puts the module and fonts in `src/terminal/web/generated/`; the shell's builds run it first. |

The UI reads one `AppController` through `useHostController` or
`useMockController` with `?mock=`. Keep I/O outside components. Surface
errors in the affected Block when possible. Reserve global errors for
pairing, listing or changes with no remaining view. Display the reason
for a refusal in context. Read [pairing and layout rules](boundaries.md)
for state ownership and fixture boundaries.

The Host protocol's types, and the Dispatcher's API beside them, come from the Rust
(`../protocol/tests/schema.rs`). After a protocol change there, regenerate them, and never edit
`src/host/protocol.ts` by hand.
