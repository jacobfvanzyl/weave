# Pairing, layouts and native Threads

Paths and commands use the app directory as their starting point.

Settings → Connections (WVE-283, WVE-117) reads `connections/list` only while the panel is open.
Use the `webhooks` feature check. Keep keys and setup on the Dispatcher. The `inbox` UI
check also captures connection health on all three layouts.

## Boundaries

- The app is a remote client of the Host (ADR 0010). It speaks the Host protocol
  (`../docs/specs/wve-85-host-protocol.md`, `../docs/specs/wve-90-remote-clients.md`)
  for machine resources. Conversations use the native Thread protocol via
  the Dispatcher. Pi owns tools and the journal. The paired AG-UI option
  changes the projection of that same Thread (WVE-338).
- It pairs only with the Dispatcher, from `weave pair`'s QR code
  (`weave://pair-dispatcher?url=…&code=…`), lists the person's Hosts from it (`hosts/list`), and
  reaches each through a connection the Dispatcher carries, terminals' streams included (ADR 0030,
  `../docs/specs/wve-175-dispatcher.md`, "Devices reaching Hosts"). It never connects to a Host
  directly, and has no fallback while the Dispatcher is away: it says so and shows the Hosts it
  last listed. A window uses one pairing at a time. WVE-345 adds an optional
  independent cloud trial. Switching reloads the window. Keep the profile fixed
  for the life of the page, including late replies and offered streams.
- In the app's shell the Rust core opens every connection and proves the device itself, with its
  key in the Secure Enclave, then relays it to the page, which speaks the Host protocol and the
  Dispatcher's API on it as anywhere else (`src/host/routes.ts` is the seam, `src/mac/routes.ts`
  the shell's side, the iPad's and iPhone's too). The page never holds the key nor asks for a
  signature. On the iPad and iPhone the core keeps the pairing in the app's own directory.
- The Mac is the exception for its own Host (ADR 0032, WVE-204). Its core reaches this
  Mac's Host over its Unix socket, as local clients do (ADR 0030), with or without the Dispatcher,
  and every other Host through the Dispatcher. The Mac shares the pairing and
  Secure Enclave key the computer's CLI keeps (`weave dispatcher connect`,
  `~/.local/state/weave/client/`): it's one device to the Dispatcher, and forgetting the
  primary Dispatcher in the app forgets the CLI's pairing too. The trial uses
  its own key and has no path to local Host sockets or push registration.
  Scope drafts, recent choices and Host lists with `pairingKey`. Notes remain
  on the device across pairing changes.
- Use the glossary's terms (`../CONTEXT.md`): threads, Hosts, directories, turns, steers,
  pending requests. A Session is a layout (ADR 0031). A native Thread may
  have a home Session. It can also open independently or in several views.
- A Session's layout is every device's (ADR 0031): what changes its tabs and Blocks goes to
  the Host (`sessions/set`), under the revision it was made on, and is made again on what another
  device saved first. Which tab is in front, focus and zoom are the device's own
  (`src/session/view.ts`) and never written to it. A Block is docked in its tab's tree, alone in
  its place, or floats over it, where it can be minimized. Closing a native Thread
  or Process Block removes the view. Closing a Host terminal Block ends that
  terminal. Offer unplaced Session resources in New Block under From this directory.
- Nothing leaves a tab empty but a Session's last (WVE-228). A tab is made by its first Block: +
  and ⌘T open New Block aimed at a new one, and a Block alone in its tab isn't moved to another.
  A tab goes with its last Block, and a layout read with empty tabs among others shows without
  them (`withoutEmptyTabs`). A Session ends with its last Block (`sessions/end`), whether that's
  closed, removed, or a terminal that exited, when it holds nothing else: unplaced
  terminals keep it, with its empty tab, to be shown or ended by hand, and closing
  that empty tab ends one that holds nothing. A layout can arrive before the terminals it names.
  Replay terminal changes received while opening the watch, and confirm a missing terminal on
  the same Host, scope and layout before pruning its Block or ending the Session. It asks only
  where closing asked already, for something busy, and says there that the Session ends too.
  Only the device that took the last
  Block out ends it, never one that merely shows an empty layout, as while a Session is being
  started. Require `sessions_end` on the Host. A change still to save when its
  Session ended elsewhere is dropped, not saved as a new Session (`host/sessions.ts`).
- For native Threads (WVE-310), `model.native` exposes the paired Dispatcher's
  inventory and independent views. The app uses the v2 contract and generated
  schema in `../protocol/thread/`. Only the directory can create Threads. A
  `weave.native-thread` Block stores only its Thread ID. Never include it in
  `sessions/add` or close the Thread on unmount. Manage the optional home
  separately and show the original tool proposal when the person approves.
  Read the owner's resource choices over the native channel. Pin only a
  complete offer with its revision. Recheck the selection on replay and
  close stale file views without replacing the composer. Test both `native`
  and `processes` in `bun run ui:check` on all three layouts.
  Both paired modes use `src/chat/native-transcript.ts` to build the same
  conversation. Project only typed publications. Keep exact reads and upload
  tickets on the attached view in `src/host/thread-resources.ts`. Send a
  Visual only to the fixed sandbox. Never treat tool text as a page.
  After building, `bun run ui:check --flow rich` covers the installed app's
  conversation path with synthetic data. Add `--browser webkit` for WebKit.
- The Host tracks local terminal membership. Tests with static transcripts
  may expose `createFixtureThread` for historical layouts. Never supply it on a live connection.
- New Bot on a Dispatcher with a native directory creates a named Thread.
  Use the same conversation and Block as any native Thread. `?mock=native`
  and `bun run ui:check --flow named` exercise this path.
  Turn into Bot in Thread actions names an eligible personal Thread in place.
  Keep its view, draft, pending decision and queue intact. Never create,
  submit or schedule as part of naming it. Use `?mock=home` and
  `bun run ui:check --flow promote` to check both the menu and ⌘K.
- Projects are the Dispatcher's (ADR 0031), and the app manages them as `weave projects` does
  (WVE-220): Add Project registers a directory, as its repository when its Host says it's in one
  (`worktrees/list`, the primary worktree and remote), offers a clone to the Project that has its
  remote on another Host, and says when the directory is a Project's already; a Project's heading
  has a menu (a long press or right-click) to rename it, add or remove a Host's location, and
  remove it. The rules are in `src/session/sessions.ts`, with no I/O. The Dispatcher has no
  `projects/watch`: the store puts each answer in its list, and another client's change shows on
  the next refresh. Nothing is offered to a Dispatcher without `projects` (`canManageProjects`).
- New Session starts from a Project (`new-session-dialog.tsx`): the Projects, most recently worked
  in first, then Add Project and Other directory; a Project gives the Host and directory, so it
  asks only which Host when the Project is on several, which worktree, and what to start with.
  A Thread requires a native directory. A terminal requires a Host with a holder.
  Opening a view in a Session leaves the Thread's home unchanged. New Block and ⌘N
  open the native Thread picker. Remember only local choices in `src/app/last-choices.ts`.
  Run `bun run ui:check --flow nativeSession` after building to test Session creation.
- For a Git Project, the New Session form offers Local or New worktree. Git writes wait until
  Start. See `src/components/use-worktree-choice.ts` and `src/session/worktree.ts`. A retry
  after a partial launch rechecks the existing checkout. Never remove it to retry. Recheck
  a chosen checkout and branch before starting, even if the picker is still open. Recover a
  failed first send in the new thread without replacing newer text or crossing a pairing.
- A Screen Block (ADR 0040) shows one chosen window or the Host's dedicated Virtual Desktop.
  Only an explicit choice on this device starts a stream. The shared layout holds neither
  credentials nor control. Keep a virtual desktop failure separate from single-window fallback.
  The Host must never share a physical display. Use `?mock=desktop` for simulated pictures.
  `visible-screens.tsx` keeps each visible Screen attached across changes to the Block tree.
  Keep this lifetime tied to visibility. The last disconnect restores the desktop's windows.
- An App Block (ADR 0042) keeps one window for its Session between viewers. Use
  `?mock=apps` for two windows from one process in different worktrees. `⌘⇧A` lists
  windows on explicit request. Save the Block before `screens/keepWindow`. A saved
  layout or reconnect never issues that request on its own. `app-window-views.ts`
  remembers a choice for one exact assignment in this app only. Closing or replacing
  that Block releases it on the Host. A disconnect only stops this viewer. Control
  always starts off. After a permission error opening an assigned window, read access
  without prompting. If both grants are present, retry attachment once with the original
  binding. When the assignment is gone, offer a new selection.
- Everything the person does to a layout is a command (`src/app/commands.ts`): keys, the Mac's
  menu bar, a Block's menu and the palette run the same ones. Add to the table there, and handle
  it with `useCommand` in the component that can do it. Palette aliases are for an explicit
  `>` search only. Keep exact titles ahead of group names and aliases out of external links.
