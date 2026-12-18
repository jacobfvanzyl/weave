# iOS builds, pairing and offline notes

Paths and commands use the app directory as their starting point.

The same shell, built for iOS (ADR 0033, WVE-221): `bun run ios:build` runs `tauri ios build`
on `src-tauri/gen/apple`, a release build exported for development, signed by the team in
`tauri.conf.json` (`bundle.iOS.developmentTeam`), and `bun run ios:install -- --device <udid>`
puts it on a device. Xcode needs an account of that team signed in (Settings, Accounts) to make
a provisioning profile the first time. It needs `xcodegen` and the Rust targets
`aarch64-apple-ios` and `aarch64-apple-ios-sim`. The Xcode project is generated once and kept:
edit `gen/apple/project.yml` and the files beside it, not the `.xcodeproj` alone, and never run
Xcode's build on it without Tauri's (`tauri ios build` or `ios dev`), which its Rust step asks for
its options.

A device pairs with the Dispatcher on the pairing screen, from `weave pair`'s link or its URL and
code, and the core keeps the pairing and the Secure Enclave key in the app's own directory: it's
the device's alone, shared with nothing. There's no Host of the device's own or menu bar.
Request alerts are opt-in. The page lays out above a software keyboard (`src/app/use-soft-keyboard.ts`:
the web view keeps its size under one, so the page follows what's visible), and a terminal takes
touch itself (`src/terminal/web/view.ts`).

To try it by hand without the person's Dispatcher, `bun scripts/dev-stack.ts` runs a dev
Dispatcher and Host and prints a URL and code; a simulator reaches it at `ws://127.0.0.1`, which
`Info.ios.plist` allows for local networking only. Use a simulator for a dev Dispatcher to protect the device’s existing pairings.

**New note**, **Recent** and title search work offline from Home and the pairing
screen. The `note_titles` command returns IDs, titles and modification times.
Only **Recent** should request excerpt and thumbnail previews. Keep device
notes outside the pairing and Session lifecycle. The app
core in `src-tauri/src/notes/` journals Pages and immutable drawings in the
private Coppermind directory. SQLite is the recovery source. Done and Export
publish a complete local `.cpr` through `weave-coppermind`. Only a future
Dispatcher acknowledgement can advance a merge base. No note sync yet.

The Mac and iPhone edit text and captions and show PNGs. On iPad, Capture.swift
owns the continuous Page and PencilKit. Recent imports the original WVE-301
draft by its stable ID and leaves `coppermind-quick-note.plist` untouched.
Leave the device’s pairing alone. On a physical iPad, launch offline, start
with a stroke, type two paragraphs, split at the cursor, insert a drawing,
duplicate it and change one copy. Check palm rejection, growth, scrolling and
rotation. Lock and force-quit during saving and after the local save indicator.
Reopen from Recent and compare the last durable edits. Cancel an untouched
Page and confirm the list is unchanged. Share, unzip the resulting `.cpr` and
check `read.html`, `note.md` and the PNGs away from Weave.
