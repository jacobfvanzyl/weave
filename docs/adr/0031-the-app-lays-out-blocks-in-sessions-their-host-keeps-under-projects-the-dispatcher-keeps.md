---
status: accepted; superseded by ADR 0038 for Sessions, tabs and Blocks, which are Rex's; restored by ADR 0039: Sessions, tabs and Blocks are Host-kept again in the app
date: 2026-11-08
---

# The app lays out Blocks in Sessions their Host keeps, under Projects the Dispatcher keeps

At the desk the person works in Rex. They keep one Rex session per project, with its tabs split into panes: a TUI on a thread in one, and terminals beside it (ADR 0018, ADR 0025). They want to keep that layout but leave Rex for weave's own app (WVE-199, [research](../research/herdr-t3code-and-a-tauri-app.md)). They also want to register a piece of work, such as Odin, once, and work in it on this Mac and on homelab-1 alike.

The app today shows a thread chat-first, with a worktree's terminals in a panel beside it whose arrangement each device keeps (ADR 0022). It groups threads by repository under each Host (WVE-162). Neither the app nor the Host has a layout to share, or anything above a Host's repository.

So the app is organised as Project → Session → Blocks.

- **A Project is a named piece of the person's work, kept by the Dispatcher.**
  - It has at most one location on each of the person's Hosts: a repository, recorded by its primary worktree, or a directory outside one.
  - The Dispatcher keeps it because it is the only one of the person's programs that sees every Host (ADR 0030), and a Project is the person's, not one computer's, as WVE-187 decided.
  - A repository on another Host joins a Project when its remote matches and the person agrees. A directory joins by name.
  - Hosts learn nothing new.
- **A Session is one directory of a Project on one Host.** For a repository, that is one of its worktrees, and a directory has one Session.
  - It holds a layout: tabs, each a tree of rows, columns and stacks with Blocks at the leaves, and Blocks floating over them. (Stacks went in WVE-203: see below.)
  - Its Host keeps the layout as a document it stores and versions but doesn't read, as Herdr's core keeps its layout. The newest write wins, and every client watching the Session gets each new revision.
  - A worktree's Session ends with the worktree.
- **A Block is what one pane shows.**
  - Its type has a reverse-DNS name: `weave.thread` and `weave.terminal` first, then a tool call's view (ADR 0012), a diff, a browser, and types of the person's own.
  - A Block points at a thread, a terminal or another thing on the Session's Host, and owns nothing. Closing it hides what it shows, which keeps running.
  - Any mixture of types can sit anywhere in a layout. A thread or terminal from another directory on the same Host may sit there too.
  - A client without a Block's type shows the Block's type and props as text. That is the text floor of ADR 0018.
- **Each device keeps its own view of the layout.** Focus, zoom, the tab in front and scroll positions stay on the device, as does how it presents the layout: a phone shows each tab as a stack, one Block at a time. None of this is written to the document.
- **Bots stay outside Projects and Sessions.** (WVE-178 puts a Bot in a Session of its own kind: see below.)
  - A Bot's thread moves between Hosts (ADR 0028, ADR 0030), and a Session is on one Host. (Not yet: since WVE-118 each Bot stays on the one Host it names until moving is built, WVE-217.)
  - Apps list Bots beside Projects. A Bot opens in a Thread Block of its own, which follows the Bot's thread to each successor. (Replaced in WVE-178: a Bot opens as the Session at its home.)
  - A Bot's agent reaches any thread through the Host tools (ADR 0023, ADR 0029). Nothing ties a Bot to a Project.
- **"Session" takes this meaning, so the code and the wire stop using it for threads.**
  - ADR 0021 kept `session/*`, `sessions/*`, `sessionId` and the Host tools' names until the mismatch cost more than a major version of the Host protocol. A second meaning for the word costs more.
  - The Host protocol moves to version 3 and says thread throughout (WVE-200).
  - ACP's session keeps its name in ACP's methods and payloads.

## Considered options

- **Layout per device, as ADR 0022 has it for terminals.**
  - Every device would arrange a Session again, and the iPad wouldn't show what the Mac does.
  - Rex's server, Herdr's core and tmux all keep the layout beside the processes.
- **Layout in the Dispatcher.** It sees every Host, but a Session is on one Host. Its layout would disappear whenever the Dispatcher was away, even though the Host and its threads were up.
- **The Host reading the layout, with Block types in the Host protocol.**
  - The Host would model panes, and every new Block type would change the protocol.
  - Keeping an opaque document lets clients share what they place without the Host modelling devices or fidelities, which is why ADR 0018 rejected Places.
- **A Repository as the Project, one per Host.** Odin on this Mac and Odin on homelab-1 would be two things to register and two places to look.
- **A Project grouping several repositories.** Nothing asked for it, and it blurs which Session a thread belongs to.
- **Worktree, Space or Workspace as the name for Session.**
  - Worktree is git's word, and a Project may be a plain directory.
  - Space and Workspace are Herdr's and Portal's words.
  - Session is what tmux and Rex call a layout of panes, and it's the word the person reaches for.
- **Sessions spanning Hosts.** Every Block would need its Host named, and a layout would break whenever one Host was away.

## Consequences

- **Amends ADR 0022.** The Host keeps each Session's layout, so where a terminal shows is shared rather than each device's own choice. A terminal still belongs to its worktree and outlives its Blocks. Closing its Block hides it, and ending it is an action of its own.
- **Amends ADR 0021.** The code and the wire say thread (WVE-200). Every client, every paired device and the Dispatcher move to version 3 together.
- **ADR 0012 still holds:** placement stays the clients' choice. Clients write the layout, and the Host only keeps it. Handing a Block to a Surface (WVE-184) is the device's own and isn't written to the document.
- **Without the Dispatcher there are no Projects.** A client groups its Hosts' Sessions by repository, as the app does now.
- **Directories no Project names** keep their threads and terminals under their Host, as now, until the person names the directory as a Project.
- **Left to the issues:**
  - WVE-202 settles the document's shape, and whether its schema lives in the Host protocol or in the app.
    Settled there (2026-11-09): the shape is typed in `weave-host-protocol` (`sessions::layout`), with
    golden fixtures and in the schema the app's types come from, while the Host keeps the document as
    JSON it doesn't read. The Host makes a Session for any directory a thread or terminal starts in,
    inside a Project or not. `sessions/set` may name the revision it builds on, and a client may end a
    Session by hand.
  - WVE-189 settles the Project record and its commands.

## Settled in WVE-203 (2026-11-10)

- **Closing a Block closes what it shows.** This replaces "closing it hides what it shows, which keeps running", above and in ADR 0022's amendment.
  - A thread closes, as `thread/close` does, and stays among its Session's closed threads, from where it opens again in a Block. A thread exists apart from its Block.
  - A terminal ends. It is one to one with its Block: a terminal that ends anywhere takes its Block with it.
  - A client asks first when that would cut something off: a turn running, a thread waiting on the person, or a command running in the terminal.
  - Only a deliberate close does this. A Block that leaves a layout otherwise, as when another device's write drops it, leaves its thread or terminal running, to be shown again.
- **A Session that ends is gone for good.** There are no closed Sessions to keep or bring back.
  - Ending one closes the threads open in it and ends its terminals, then forgets its layout. The Host does it (`sessions/end`), so it's the same from any client, and refuses while a turn or a command is running. This replaces WVE-202's `sessions/end`, which forgot the layout and left the rest.
  - Its directory stays, a worktree too. A thread or terminal that starts there later makes a new Session, with no layout. Removing the worktree is a separate step, which an app may offer alongside.
- **A client makes a Session, and a Session holds only what was put in it.** This replaces WVE-202's rule that the Host makes one when a thread is first prompted or a terminal starts in a directory, and counts everything there as the Session's.
  - A Session is made when a client starts one: by giving something a Block in a directory that has none (`sessions/set`, `sessions/add`). The Host makes none on its own, so a directory where threads only ran from the TUI or a schedule has no Session and isn't in an app's list.
  - Its threads and terminals are those given a Block in it, by starting one there or by bringing in one started elsewhere, and those its own threads started. The Host keeps that list (`sessions/add`), since it ends them with the Session and doesn't read the layout.
  - A thread started elsewhere doesn't join a Session because it runs in its directory. Apps offer what's elsewhere in a Session's directory when a Block is added, and say nothing else of threads in no Session: no banner, no notification, no count.
  - Ending a Session closes and ends only what's its own.
  - The person's words: "Threads started from elsewhere shouldn't magically upsert into sessions. Only ones started as Blocks play along in a session."
- **A Block in a tab is docked or floating, never behind another.** The document had `stack` nodes, Blocks one behind another in one place, which the app drew as a pane with a tab per Block. They went (layout version 2): a docked Block has its place in the tab's tree to itself.
  - A floating Block can be minimized, put away as its name at the tab's bottom right, and brought back where it floated. That's in the document, so it's the same on every device.
  - A Block dropped on the middle of a docked one trades places with it; on an edge, it docks beside it.
  - A reader of a version 1 document keeps a stack's first Block where it was. The rest leave the layout, and what they showed carries on.
- **Nothing is placed for the person.** A thread or terminal of a Session that no Block shows, as one a thread of it started, has no Block until someone gives it one: clients list what a Session has that isn't shown. A new Block docks beside the one with the keyboard, to its right while that one is wider than tall, else below it, for every device.
- **A Session with no layout shows an empty tab.** There's nothing to derive one from: it has only what was given a Block.
- **Apps list the Sessions their Hosts keep, not threads, and make none up.** A client doesn't show one for a directory because threads once ran in it. (WVE-203 first listed one for every directory with a listed thread, closed ones included, which showed worktrees long gone.) The one exception is on screen only: a Session being started shows before its first Block makes it. The Dispatcher's Projects group them, each Session saying which Host it's on, and those in no Project stay under their Host. A Host is a heading only for those: one whose Sessions are all in Projects isn't listed. A Project with no Session yet is listed, for starting one.
- **"Tab" is the word,** not Rex's "window": the document says tabs, and the Mac app has windows of its own.
- **A change to a layout names the revision it was made on** (`ifRevision`). When another device saved first, the client makes the change again on what that device saved, so neither loses the other's.

## Settled in WVE-178 (2026-11-11)

- **A Bot is a Session of its own kind** (ADR 0028, as WVE-178 settled it there). This replaces "Bots stay outside Projects and Sessions" and a Bot opening "in a Thread Block of its own", above. That was written while a Bot's thread could move between Hosts; since WVE-118 a Bot stays on the one Host it names, as a Session does, so it can live in its home there.
  - In the person's words, "a slightly special type of Session", "skinned not to have multiple Tabs at all and a single Thread block that is always locked to the top left".
  - It's the Session at the Bot's home on its Host, made as any Session is, by the Block the Bot's thread gets. The Host knows nothing of Bots: the app lists that Session under Bots, above the Projects, and nowhere else, and once the Bot is removed lists it under its Host as any Session.
  - It has one tab and no tab bar, the Bot's name in its place. The Bot's Thread Block is the first docked Block of that tab, at the top left: it isn't closed, moved, floated, minimized or swapped, and no Block is dropped before it, to its left or above it. Other Blocks dock to its right or below it, or float, as in any Session. No second Thread Block is offered.
  - The app keeps that Block on the Bot's current thread. When the Bot starts a new thread, or another device's write leaves something else there, the client writes the layout so again: the Block showing the old thread gives its place to the new one and leaves the layout, its thread running on, as a Block that leaves a layout other than by a deliberate close does (WVE-203, above).
  - Bots still belong to no Project, and still reach any thread through the Host tools.
- **A thread a Bot started elsewhere joins the Session of its directory when the person taps it** on the Bot's page: it gets a Block there, and the Session is made if there's none, as a thread brought in from elsewhere does (WVE-203, above). It doesn't join one by itself.
