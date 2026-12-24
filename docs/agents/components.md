# Weave component map

Paths are relative to the repository root.

| Path | Ownership |
| --- | --- |
| `projects/` | [Local Weave Projects](../../projects/README.md), the standalone Rust library and CLI for Project identity, local Placement, Working Tree selection and offline PandoFS versions (ADR 0054). |
| `rpc/` | The Rust JSON-RPC driver (`weave-rpc`) for machine connections over Unix sockets, WebSockets and in-process streams. No agent runtime. |
| `protocol/` | The Host protocol (`weave-host-protocol`): wire types, roles, error codes and versions, with golden snapshots, the JSON Schema the app's TypeScript comes from (`tests/schema.rs`, feature `schema`), and the permission policy. No I/O. Specs in `docs/specs/`. |
| `compute/` | Standalone TypeScript command service, contracts, grants, leases, machine adapters and storage. Pi and the Dispatcher are consumers. See [Compute](../../compute/README.md) and [the embedding](../../protocol/compute/README.md). |
| `pandofs/` | Weave's PandoFS embedding. See [direct directories](../../pandofs/direct/README.md) for command-local transfers and [Working Trees](../../pandofs/README.md) for hosted access. The separate PandoFS repository owns the native engine and storage formats. |
| `protocol/thread/` | The native Thread protocol (`weave-thread-protocol`, WVE-308, ADR 0047). TypeScript owns the v2 wire contract in `v2.ts` (WVE-311). Run `npm run generate --prefix durable` to update its Rust bindings and JSON Schema. The v1 reader and replay rules remain in Rust. No ACP dependency or I/O. See `docs/specs/wve-309-thread-v2.md` for the current contract and `docs/specs/wve-308-native-threads.md` for v1. |
| `host/` | The weave Host (`weave daemon`) serves machine resources, including Sessions, files, terminals and screens, over local and Dispatcher-carried connections. Read `host/AGENTS.md`. |
| `durable/` | Strict TypeScript for the native Pi Durable Thread authority, local and Durable Object execution (ADR 0047, WVE-309). Pi owns the journal, queue and approvals. Run `npm run typecheck --prefix durable`. See `durable/native/README.md`. |
| `coppermind/` | The portable Coppermind document library (`weave-coppermind`, ADR 0046). Reads and writes self-contained capture files. Keep UI, storage and networking in the callers. |
| `dispatcher/` | The Dispatcher (`weave dispatcher`, ADR 0027) keeps Projects and triggers, routes native Threads and their Bot names, and carries device connections to joined Hosts. Runs no agents. Read `dispatcher/AGENTS.md`. |
| `cloud/` | The personal deployment of the TypeScript Dispatcher and Pi Durable authorities in `durable/cloud/`. See `cloud/README.md` for protected bindings, pairing, operator commands and service limits. |
| `edge/` | The optional public webhook Worker (WVE-117). One SQLite-backed Durable Object per Dispatcher. See `edge/README.md` for local tests, deployment and recovery. |
| `remote/` | The server's end of remote access (`weave-remote`), which the Host and the Dispatcher share: the WebSocket, which the Dispatcher listens on and a Host serves over the connections it opens to it; the Dispatcher's turning it on with pairing and its Tailscale Serve entry, whose `Serve` a Host uses only to remove the one it made before WVE-197; pairing offers and signature checks; and the first requests on a Host's connection to the Dispatcher it joined. Each program keeps its own devices, and only the Dispatcher pairs any. |
| `host-client/` | A Rust client of the Host (`weave-host-client`): hello, typed requests, the Host's messages in order; a WebSocket to the Dispatcher and device credentials, a Host's Secure Enclave key among them; and connections the Dispatcher carries to the person's Hosts (`carry`), the only way a client off a Host's computer reaches it; and the computer's own pairing with the Dispatcher (`paired`), which the CLI and the Mac's app share. |
| `cli/` | The `weave` binary and its subcommands (`weave-cli`), Host autostart and its launchd and systemd services included. Read `cli/AGENTS.md`. |
| `protocol/api/` | TypeScript-owned Weave operations (WVE-310). Generate the Rust CLI bindings and discovery catalog with `npm run generate --prefix durable`. |
| `screen/` | The optional `weave-screen` helper on macOS 14 and later. The Host runs one process to share chosen windows or its dedicated Virtual Desktop. Read `screen/AGENTS.md` before working in it. |
| `fake-screen/` | A scripted screen helper for isolated Host and Dispatcher tests. It needs no display access. |
| `holder/` | The holder (`weave-holder`, ADR 0022): keeps one terminal's PTY, shell and screen alive for the Host, with libghostty-vt, which it builds with Zig at the commit `ghostty.toml` pins. Read `holder/AGENTS.md`. |
| `app/` | The weave app: a React client of the weave Host for the Mac, iPad and iPhone, in one Tauri shell (ADR 0032, ADR 0033, ADR 0039; WVE-91, WVE-204, WVE-221): `app/src-tauri`, a crate outside the Cargo workspace whose core links `weave-host-client`. It lists the person's Sessions under their Projects, which it adds and changes too (WVE-220), and shows each as tabs of Blocks, laid out from the document its Host keeps (ADR 0031, WVE-203), and opens Bots as named native Threads (WVE-310). It draws terminals in the page, with libghostty-vt built to WebAssembly at the holder's pin (WVE-205). Read `app/AGENTS.md` before working in it. |
| `trackpad/` | Independent native iPhone/iPad trackpad and Mac companion; WVE-81. Read `trackpad/AGENTS.md` before working in it. |
| `scripts/` | `update-hosts`: rebuild weave in release, install a copy in `~/.local/bin` and restart the Host, here and on the person's other computers over SSH. `sweep-build`: keep only the latest debug build. |
| `docs/adr/` | Decisions, from ADR 0008 on. |
| `docs/specs/` | The Host protocol (WVE-85), remote clients (WVE-90) and the Dispatcher (WVE-175). |
| `docs/research/` | Dated research: evidence, not implementation requirements. |
| `docs/agents/` | Tracker and domain guidance. |
| `docs/hardware/` | The person's hardware that agents use, such as the bridge Pi: what it's for, how it's set up, and the rules for using it. |
| `.agents/tools/linear/` | Deliberately isolated, pinned tracker CLI. |
