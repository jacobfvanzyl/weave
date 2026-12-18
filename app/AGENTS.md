# Weave app

Read the [root guide](../AGENTS.md) and live issue first. This React
client uses one Tauri shell on Mac, iPad and iPhone (ADRs 0032–0033).
The app's Rust crate and lockfile live in `src-tauri/`. Check the
[layout](docs/layout.md) before moving code or changing the controller.

## Commands

Run from `app/`, with Bun 1.4.3:

```bash
bun install
bun run check                # tests, type check and build
bun run dev                  # http://localhost:5174/?mock=thread&idiom=phone
bun run ios:build            # release build for the iPad and iPhone, signed for development; -- --simulator for a simulator's
bun run ios:install -- --device <udid>   # install and launch it (`xcrun devicectl list devices`); or --simulator <name>
bun scripts/dev-stack.ts     # a dev Dispatcher and Host to pair a simulator with: prints the URL and a code
bun scripts/protocol-types.ts            # regenerate src/host/protocol.ts from the Host's schema
bun run mac:dev              # the Mac app around Vite's dev server, reloading as you edit
bun run mac:test             # the core's tests (a dev Host and Dispatcher) and clippy
bun run mac:install          # release build, signed, in ~/Applications; -- --open to open it
bun run ghostty:web          # the terminal: libghostty-vt in WebAssembly, into src/terminal/web/generated
bun run mac:terminal-check   # the built app on a dev Host's terminal: what it draws, a flood, a key to its frame
```

- Build the isolated test binaries with `cargo build -p weave-cli -p
  weave-holder -p weave-fake-screen` from the repo root. Check that
  Host tests ran. Use temporary Hosts, a loopback dev Dispatcher and a
  simulator for pairing tests. Leave the installed stack, real pairings
  and Tailscale Serve unchanged.
- See [verification](docs/verification.md) for fixture selection, Ghostty,
  screenshots, WebKit and Thread parity. Run `bun run build` then
  `bun run ui:check` for affected flows across phone, tablet and Mac.
  Exercise native Threads and Processes on all three. Review fixture and
  snapshot diffs. Use accessible roles and names in Vitest.
- Read the [Mac](docs/mac.md) or [iOS](docs/ios.md) instructions before
  shell changes, signing, installs or device checks. Change the generated
  Apple project through its source files. Build through Tauri.

## State and privacy

- Read [pairing and layout rules](docs/boundaries.md) before changing
  connections, Projects, tabs, Blocks or Session commands. Pair with the
  Dispatcher. The Mac’s primary profile may reach its own Host locally, even
  offline. Remote Hosts always require the Dispatcher. The Rust core owns keys and connections.
- Keep one profile throughout a window's lifetime, including late replies
  and stream offers. Switching reloads the window. The independent cloud
  trial has its own key and no local Host sockets or push registration.
  Scope drafts, recent choices and Host lists with `pairingKey`. Preserve
  local notes across pairing changes. The Mac's primary pairing is shared
  with its CLI.
- Only the native directory creates Threads. A native Block stores the ID.
  Never add that Thread through `sessions/add` or close it on unmount.
  Naming a Bot preserves the Thread, draft, queue and pending decisions.
  Show the original proposal on approval. Bind resource reads and uploads
  to the attached view. Keep Visuals in the fixed sandbox.
- Read [work navigation](docs/work.md) for the inbox, deep links,
  notifications and search. Keep searches local. Retain offline capture
  and note retrieval before pairing. See [offline notes](docs/ios.md).
- Follow the [design conventions](docs/design.md) for type, loading,
  motion and shared controls.
- Agent text fetches nothing without consent. Markdown images become links that ask first, and the
  built app runs under a Content Security Policy (`src/content-security-policy.ts`, added to the
  page at build time only) that loads nothing from another address but the Dispatcher's
  WebSockets.
- Xcode builds use Xcode's configured DerivedData location. Never pass `-derivedDataPath` or
  `-resultBundlePath` under `/tmp` or the home directory; an isolated build goes under
  `/Volumes/External/Build/xcodebuild.noindex/<name>` and is removed afterwards.
- The bundle id is `com.veezee.weave`, the Mac's and the iPad's and iPhone's. Leave the Alpha installed on devices
  (`com.veezee.alpha`) and its Portal pairings alone; removing it is a deliberate step.
- Keep device acceptance separate from unit tests and simulator runs, and record devices and OS
  versions with it.
- Never commit signing assets, provisioning profiles, device keys or Xcode user data.
