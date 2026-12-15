# weave

The `weave` terminal client and the Host it connects to, which runs ACP agents and keeps their threads going for any number of clients.

## Language

### Host and clients

**Host**:
The long-lived per-user process on one computer that runs agents and owns their threads, outliving the clients connected to it.
_Avoid_: server, Portal, Host Daemon

**Client**:
A program connected to the Host on someone's behalf, such as the app, `weave run`, or the TUI.
_Avoid_: frontend, UI, consumer

**Remote client**:
A client on another computer than the Host's, which reaches it through the Dispatcher on behalf of a paired device.
_Avoid_: network client, mobile client

**Paired device**:
A device of the person's that the Dispatcher has paired with, and lets reach the person's Hosts until it's revoked there.
_Avoid_: credential, principal, token

**Agent**:
An ACP agent program the Host can launch, known by an id: a preset, one defined in the Host's configuration, or one from the ACP registry.
_Avoid_: adapter, provider, model

**Agent update**:
A newer version of a preset's or registry agent's program than the one a thread's process runs, which the Host looks for when the thread opens.
_Avoid_: upgrade, new release

**Client tool**:
A tool the Host offers a thread's agent that an attached client runs on its own device, such as putting text on that device's clipboard.
_Avoid_: client-side MCP server, frontend tool, local tool

**Host MCP server**:
The one MCP server, `weave`, that the Host offers every thread's agent, carrying client tools, the Host's own tools and the tools of upstream servers.
_Avoid_: weave MCP, bridge, proxy, gateway

**Upstream server**:
An MCP server in the Host's configuration that the Host connects to itself and offers through the Host MCP server.
_Avoid_: proxied server, backend server

**Service**:
A client that does work for the person rather than showing them anything, such as the Dispatcher. A Host lets it do less than a paired device.
_Avoid_: integration, daemon, bot

**Service tool**:
A tool the Host offers threads' agents that a service declares and runs, answering each call over its own connection.
_Avoid_: remote tool, plugin

### Threads

**Thread**:
A conversation with its own identity and history. One Host at a time is responsible for its work, wherever the person views it.
_Avoid_: session (a Session is something else, and ACP's session is the agent's side of a thread), chat, conversation

**Thread authority**:
The one runtime responsible for accepting work, keeping a Thread’s journal and answering attached clients. Today the Thread’s Host is its authority.

**Open thread**:
A thread the Host holds with its agent running, which clients can attach to and prompt.
_Avoid_: live thread, active thread

**Suspended thread**:
A thread whose Host or agent stopped while it was open. Its Host can take it up again, including while nobody is attached.
_Avoid_: dormant thread, orphaned thread

**Closed thread**:
A thread the Host no longer holds. It can be opened again from the agent's own history when the agent supports that.

**Blank thread**:
An open thread nobody has prompted yet, so there is nothing in it to come back to.
_Avoid_: empty thread, draft

**Headless thread**:
A thread whose permission requests a permission policy answers, so it can run with nobody attached.
_Avoid_: background thread, run


**Subagent thread**:
A thread an agent starts under another one. It shares its parent's journal and attached clients.
_Avoid_: subthread

**Delegated thread**:
A thread of its own, with its own journal and agent, that another thread's agent started through the Host, on this Host or, through the Dispatcher, on another of the person's Hosts. It records the thread that started it, and the other Host that thread is on.
_Avoid_: child thread, spawned thread, subagent

**Report**:
The Host's message to a thread about a turn that thread's agent began in another thread, on this Host or, through the Dispatcher, on another of the person's Hosts: how the turn ended, or that it waits on a person.
_Avoid_: notification, callback

**Label**:
A short tag a client puts on a thread, which listings carry and can be filtered by. It means nothing to the Host.
_Avoid_: tag, category, folder

**Successor**:
The thread or turn that carries another's work on: the turn continuing an interrupted turn, or a Bot's new thread. Clients following the one, and reports to it, follow it to its successor.
_Avoid_: continuation thread, next thread

**Attach**:
A client's relationship with an open thread: it receives the thread's events and pending requests, and keeps the thread open while it lasts.
_Avoid_: subscribe, join, connect

**Reopen**:
Moving an open thread to a new process of its agent, on the version the agent's new threads get, keeping the thread's id and journal. Before the first prompt the new process can start a fresh ACP session for it.
_Avoid_: restart, reload (the TUI's own restart)

### Work while the person is away

**Dispatcher**:
The person's program, apart from their Hosts, that the Hosts connect to and the person's devices and agents reach them through; it keeps triggers and Bots and starts their work on the Hosts as a service. Hosts work on without it.
_Avoid_: scheduler, coordinator, orchestrator, automation engine

**Trigger**:
A schedule or webhook the Dispatcher keeps, each occurrence of which starts a turn on one of the person's Hosts with nobody there.
_Avoid_: automation, routine, job, cron

**Occurrence**:
One time a trigger fires, which the Dispatcher records whether it started a turn or was skipped, and why.
_Avoid_: run, execution, invocation, job

**Schedule**:
A trigger whose occurrences come at the times a cron expression gives, or once, at one time, in a time zone, each starting a turn in a new thread, prompting one named thread, or prompting a Bot.
_Avoid_: cron job, timer, routine

**Catch-up**:
An occurrence that starts late, once, for the latest time a schedule missed while the Dispatcher couldn't start it; the times it missed before that are recorded as skipped.
_Avoid_: backfill, retry

**Bot**:
A named assistant the Dispatcher keeps, with an agent, a permission policy, triggers and a home on the Host it names, whose work goes on there in one thread at a time. The person makes one, or asks one of their Bots to make another, which does nothing until the person prompts it.
_Avoid_: resident, persona, dot, always-on agent, profile

**Home**:
A Bot's own directory on its Host, a git repository of its own whose files are its memory, in which its threads run. Its Host makes it as the Bot is added. It isn't the Host's home directory, though it's usually under it.
_Avoid_: workspace, memory store, Bot directory

**Wake-up**:
A one-off schedule a Bot asks for through the Dispatcher's tools, which prompts the Bot's own thread at the time it gave.
_Avoid_: reminder, timer, alarm, heartbeat

**Inbox**:
The person's shared list of things in weave that need their attention, kept by the Dispatcher. Seeing a request in the inbox and answering it are separate.
_Avoid_: push queue, activity log

**Edge**:
The optional service on the internet that holds public webhook deliveries until the Dispatcher connects to collect them.
_Avoid_: relay, gateway, proxy, cloud

### Projects, Sessions and Blocks

**Project**:
A named piece of the person's work, kept by the Dispatcher, with at most one location on each of their Hosts: a repository there, or a directory outside one.
_Avoid_: workspace, space, repo

**Session**:
One directory on one Host, for a repository one of its worktrees, holding tabs of Blocks laid out the same on every device. The person starts one from a client, and its Host keeps it until it ends, which is for good. It holds the local threads and terminals given a Block in it, those they started, and the individual Mac windows the person assigned to its App Blocks. A Project's Sessions are those in its locations. A Bot's Session is listed as the Bot and has one tab at its home with its thread's Block locked to the top left.
_Avoid_: workspace, space, window

**Tab**:
One arrangement of Blocks in a Session: docked side by side and one above another, or floating over those. A Session has one or more.
_Avoid_: window, workspace, page

**Block**:
What one place in a tab shows, docked or floating. Closing it closes a local thread, ends a terminal, stops viewing a Screen, returns an App Block’s window to the Mac or removes a view of a thread on another Host.
_Avoid_: pane, panel, widget

**App Block**:
One window the person keeps for a Session on its Host's Mac. It stays on a display of its own when the person switches away, even with no viewers. Two windows of one application can belong to different Sessions. Releasing a window leaves the application running.
_Avoid_: application, Space, app session

**Screen**:
A live view of a window or the Virtual Desktop on a Host's Mac. When the last view ends, any windows moved for that view return to the Mac. The applications keep running.
_Avoid_: Surface, mirror

**Virtual Desktop**:
The person's separate display on a Host's Mac, sized for a Screen Block. Windows the person brings there return when the last view ends.
_Avoid_: Space, physical display, Surface

### Notes

**Note**:
One document the person can write in, draw on and link to, whether or not they have a Session open.

**Note library**:
The person's collection of notes shared through their Dispatcher. Each device keeps recent and pinned notes available offline and fetches others when opened.

**Cell**:
A piece of a note the person can move or link to as a whole, such as a passage of text, a drawing or a calculation with its result.
_Avoid_: Block

**Text cell**:
A passage that stays together across paragraph breaks until the person splits it.

**Ink cell**:
A drawing or handwritten passage the person can edit stroke by stroke and move, place or link to as a whole. Its strokes belong to that cell alone.

**Section**:
A cell that holds other cells in order, including other Sections. The person can move, fold or link to the whole Section and still work with each cell inside it.

**Callout**:
A way to draw attention to a Section. Switching between a plain Section and a callout keeps the same Section and contents.

**Live reference**:
A cell that stays connected to its source. Editing a referenced cell changes it in the source note, and moving or removing the reference leaves its source in place.

**Thread cell**:
A live reference that shows a Thread's full interactive Block inside a note. The person can read, prompt and answer requests there.

**Terminal cell**:
A live reference that shows a terminal's full interactive Block inside a note. Typing in it reaches the same running terminal wherever else it appears.

**Answer reference**:
A cell that automatically keeps the latest completed answer in one Thread until the person freezes it. A frozen answer keeps the chosen words and their source as the Thread continues.

**Cell input**:
A value or piece of content one cell uses from another. A result can show which inputs it used and whether they have since changed.

**Independent copy**:
A new cell made from another cell's contents. Each can change or be deleted without affecting the other.

**Page**:
The view of a note that shows its cells in reading order. The person can run a code cell here and see the result underneath it.
_Avoid_: notebook mode

**Canvas**:
The view of a note where the person can place cells freely. Moving a cell here leaves the Page's reading order alone.

### Repositories

**Repository**:
A git repository on the Host's computer that threads' directories can be in, known by its primary worktree. It can be a Project's location on its Host.
_Avoid_: workspace

**Worktree**:
One of a repository's working trees, which threads can run in. It belongs to the person rather than to any thread, and outlives the threads in it.
_Avoid_: checkout, sandbox, workspace

### Terminals

**Terminal**:
A shell on the Host's computer that belongs to a worktree, or to a directory outside a repository, and outlives the threads and clients that show it.
_Avoid_: pane, console, PTY

**Holder**:
The process that keeps one terminal alive, apart from the Host, and is the authority on what its screen holds.
_Avoid_: terminal service, terminal server, multiplexer

**Host-run terminal**:
A command an agent runs on the Host's computer through ACP's terminal methods. It belongs to the agent's tool call, not to a worktree.
_Avoid_: terminal (the person's), client terminal

### Turns

**Prompt**:
What a person sends an agent to start a turn.
_Avoid_: message, query

**Turn**:
One prompt, any steers that join it, and everything the agent does until it answers them.
_Avoid_: run, request, exchange

**Steer**:
What a person sends an agent while its turn runs, which joins that turn instead of starting another.
_Avoid_: interjection, injection, interrupt

**Checkpointed turn**:
A turn whose agent can recover its work and outstanding questions after a restart. It keeps its identity until it ends.

**Interrupted turn**:
A turn cut off with its agent that cannot resume from a checkpoint. A headless thread continues it once, in a turn of its own; an interactive one leaves it to the person.
_Avoid_: uncertain, cancelled, aborted

**Queued prompt**:
A prompt the Host holds in a thread's queue while a turn runs, to start a later turn once the turns before it end. Every client attached to the thread sees it, and it outlives the client that sent it.
_Avoid_: follow-up, pending message

**Request key**:
A name the sender of a request chooses so that sending it again starts nothing more: the Host answers a repeat as it answered the first.
_Avoid_: idempotency token, nonce

**Pending request**:
A permission request, elicitation or client tool call from an agent that waits on a client. A client tool call is for one client; any attached client may answer the others, and the first answer counts.
_Avoid_: question, dialog, prompt

**Permission policy**:
The rules a thread answers permission requests by without asking anyone.
_Avoid_: auto-approve, allowlist

### Credentials

**Credential**:
Something of the person's that lets an agent or git act as them with an outside service, which the Dispatcher keeps and gives Hosts copies of.
_Avoid_: secret, token, key (a Host's and a device's keys are their own)

**Sign-in**:
A credential a vendor's own program made when the person signed in to it, which only the Dispatcher renews; a Host's copy of one can't be renewed.
_Avoid_: login, session, auth

### Dotfiles

**Dotfiles**:
The person's terminal and tool configuration kept in one git repository, which the Dispatcher pulls from git and syncs incrementally to their Hosts as file-level symlinks under `$HOME`, leaving Hosts with a local authoring checkout of that repository untouched.
_Avoid_: config sync, profile, stow package

### Records

**Journal**:
The numbered record of everything a thread's attached clients are sent, from which a client catches up after the last position it saw.
_Avoid_: history, log

**Transcript**:
A client's rendering of a thread's journal.
_Avoid_: history, scrollback

### Views

**View**:
The interactive page a tool names for one of its calls, which each client that can show it renders on its own device.
_Avoid_: widget, MCP App, embed, artifact

**Visual**:
A page or picture an agent made that the Host keeps with its own revisions, outliving the turn that made it.
_Avoid_: artifact, custom visual, render

**Surface**:
A display the person's device is connected to, on which the app shows part of what the device has, read only, while the device stays where the person types and answers.
_Avoid_: companion, second screen, external display, mirror, cast
