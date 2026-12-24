# weave

Weave keeps the person's Threads and work available across their computers and devices.

## Language

### Host and clients

**Host**:
The Weave service running on a Computer that exposes its available resources, such as processes, terminals and screens.
_Avoid_: agent, machine agent, server, Portal, Host Daemon

**Client**:
A program that connects to Weave on the person's behalf, such as the app or the CLI.
_Avoid_: frontend, UI, consumer

**Remote client**:
A client on another computer than the Host's, which reaches it through the Dispatcher on behalf of a paired device.
_Avoid_: network client, mobile client

**Paired device**:
A device of the person's that the Dispatcher has paired with, and lets reach the person's Hosts until it's revoked there.
_Avoid_: credential, principal, token

**Agent**:
The AI assistant that works through a turn, using a model and calling tools on the person's behalf.
_Avoid_: Host, adapter, provider, model

**Application**:
A program the person authorizes to work through its own dedicated Threads. The person can inspect and manage those Threads from Weave.
_Avoid_: paired device, Bot

**Binding**:
The person's choice of Template, resources and limits for a named requirement of an Application. A Binding can only use resources covered by current Grants.

**Client tool**:
A tool an attached client runs on its own device, such as putting text on that device's clipboard.
_Avoid_: frontend tool, local tool

**Service**:
A client that does work for the person rather than showing them anything, such as the Dispatcher. A Host lets it do less than a paired device.
_Avoid_: integration, daemon, bot

**Service tool**:
A tool a service declares and runs for a Thread, answering each call over its own connection.
_Avoid_: remote tool, plugin

### Threads

**Thread**:
A conversation with its own identity, history and work. It has one authority, wherever the person views it or its commands run. Within a Project, a Thread belongs directly to the Project and can attach to zero or more Working Trees.
_Avoid_: session, chat, conversation

**Thread authority**:
The one runtime responsible for accepting work, keeping a Thread’s journal and settling pending requests for all attached clients.

**Template**:
A reusable definition of instructions, preferences and requirements for a Thread. A Thread started from a Template keeps its chosen version until an explicit upgrade.
_Avoid_: Bot, Agent, Grant

**Open thread**:
A Thread that can accept new work, including while nobody is attached.
_Avoid_: live thread, active thread

**Suspended thread**:
An open Thread whose authority has paused. It can resume while nobody is attached.
_Avoid_: dormant thread, orphaned thread

**Closed thread**:
A Thread whose work has ended. Its history remains available.

**Blank thread**:
An open thread nobody has prompted yet, so there is nothing in it to come back to.
_Avoid_: empty thread, draft

**Headless thread**:
A thread whose permission requests a permission policy answers, so it can run with nobody attached.
_Avoid_: background thread, run

**Child Thread**:
A Thread another Thread started. It has its own identity, authority, journal and permissions, and records its parent.
_Avoid_: subprocess, subagent

**Label**:
A short tag a client puts on a thread, which listings carry and can be filtered by. It means nothing to the Host.
_Avoid_: tag, category, folder

**Successor**:
The Thread or turn that carries on another's work, such as a turn continuing an interrupted turn.
_Avoid_: continuation thread, next thread

**Attach**:
A client's relationship with a Thread or process that lets it follow work. Detaching ends that relationship while the work continues.

### Work while the person is away

**Dispatcher**:
The person's service that connects devices to Hosts and Thread authorities and keeps triggers and the legacy Project catalogue.
_Avoid_: scheduler, coordinator, orchestrator, automation engine

**Trigger**:
A schedule or webhook the Dispatcher keeps, each occurrence of which requests a turn from a Thread authority, even with nobody attached.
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
A named, long-lived Thread with optional standing instructions. It keeps the same identity, history and queue when the person changes its home or closes a view.
_Avoid_: resident, persona, dot, always-on agent, profile

**Home**:
The optional Session whose resource defaults a Thread can follow. A Thread can choose its own resources, have views in other Sessions and keep working without a home.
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
A named, portable collection of files and their history with a stable identity, a type and a default Working Tree. It starts locally and can have several Placements. Membership grants no file or execution access. [ADR 0054](docs/adr/0054-weave-projects.md) defines the model and distinguishes it from existing Dispatcher groups and Host locations.
_Avoid_: workspace, space, repo

**Standard Project**:
A Project with exactly one Working Tree. Initializing Git preserves the Project, its tree and their history.

**Git Project**:
A Project backed by one Git repository with one or more Working Trees. Selecting a branch in Weave opens or creates a Working Tree for it.

**Placement**:
A Project's persistent presence at a location, with a copy of the shared catalogue and replicas of selected Working Trees. Remote viewing and temporary directory attachments create no Placement.

**Session**:
A place to arrange tabs of Blocks and select resources for work. A Session can be a Thread's home, show a view of it, or both.
_Avoid_: workspace, space, window

**Tab**:
One arrangement of Blocks in a Session: docked side by side and one above another, or floating over those. A Session has one or more.
_Avoid_: window, workspace, page

**Block**:
What one place in a tab shows, docked or floating. Closing a view of a Thread or command leaves the work running. Closing a Host terminal Block ends that terminal. Closing a Screen stops viewing it and closing an App Block returns its window to the Mac.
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
A Git repository with its own history and refs. The Host identifies a local repository by its primary worktree.
_Avoid_: workspace

**Worktree**:
A local Git checkout belonging to a repository. It can hold a replica of a Working Tree and outlives the Threads using it.
_Avoid_: checkout, sandbox, workspace

### Working Trees and compute

**Working Tree**:
Files with a stable identity and PandoFS revision history independent of their name, Project, Computer, Thread, Session or Git worktree. A tree can stand alone. Multiple Threads and replicas can share a tree. A fork starts an independent history from an exact revision.
_Avoid_: checkout, mount, worktree

**Directory attachment**:
An authorized association between a source folder and an isolated folder on a Computer. It can synchronize before and after a command or continuously during it. A direct attachment can exist without a hosted Working Tree.

**Replica**:
A copy of one Working Tree at a location, with its own synchronization progress and possible unpublished changes. Writable replicas can be edited concurrently and reconcile when connected.

**Computer**:
A physical or virtual machine where work can run. Compatible Threads and Sessions can share one.
_Avoid_: Host, agent

**Environment**:
A versioned definition of the software and setup required for work on a Computer.
_Avoid_: Computer, Compute Profile

**Compute Profile**:
The capabilities, trust requirements and resource limits that guide the choice of a Computer.
_Avoid_: Environment

**Lease**:
A reservation of a Computer for work. Releasing one leaves other leases intact.

**Compute**:
The standalone service for running, observing and stopping commands on a named Computer. Weave embeds it and applies the person's grants, approvals and spending policy.

**Command**:
One execution on a Computer, with a durable ID and optionally a directory or a pinned Working Tree. Its status, output and stop controls survive disconnection. File delivery has a separate result. The implementation calls its private record a Process.

**Terminal**:
A command running with a pseudo-terminal. Its Terminal Block displays the screen and sends input while the command keeps its state between views.
_Avoid_: separate Terminal resource

**Holder**:
The process that keeps one terminal alive, apart from the Host, and is the authority on what its screen holds.
_Avoid_: terminal service, terminal server, multiplexer

### Turns

**Prompt**:
What a person sends an agent to start a turn.
_Avoid_: message, query

**Turn**:
One prompt, any steers that join it, and everything the agent does until it answers them.
_Avoid_: run, request, exchange

**Run**:
The part of a turn an Application follows until the work ends or needs an answer. A subsequent run can continue the same turn.
_Avoid_: turn, command

**Steer**:
What a person sends an agent while its turn runs, which joins that turn instead of starting another.
_Avoid_: interjection, injection, interrupt

**Checkpointed turn**:
A turn whose agent can recover its work and outstanding questions after a restart. It keeps its identity until it ends.

**Interrupted turn**:
A turn cut off with its agent that cannot resume from a checkpoint. A headless thread continues it once, in a turn of its own; an interactive one leaves it to the person.
_Avoid_: uncertain, cancelled, aborted

**Queued prompt**:
A prompt the Thread authority holds in its queue while a turn runs, to start a later turn once the turns before it end. Every client attached to the thread sees it, and it outlives the client that sent it.
_Avoid_: follow-up, pending message

**Request key**:
A name the sender chooses so a repeated request returns the original receipt without starting work twice.
_Avoid_: idempotency token, nonce

**Pending request**:
A permission request, question or Client tool call awaiting a response. A Client tool call is for one client. The first valid answer from an authorized client settles a question or permission request.
_Avoid_: question, dialog, prompt

**Permission policy**:
The rules a thread answers permission requests by without asking anyone.
_Avoid_: auto-approve, allowlist

### Connections and credentials

**Connection**:
A configured way to use one account with an external service. The same Connection can support tools for the Agent and authenticated commands on a Computer.

**Grant**:
Permission for a particular caller to perform specified actions on selected resources.

**Credential broker**:
The component of a Connection that applies credentials to authorized operations on the caller's behalf.

**Credential**:
Proof of identity used to authenticate with an external service.
_Avoid_: secret, token, key (a Host's and a device's keys are their own)

**Sign-in**:
A credential a vendor's own program made when the person signed in to it.
_Avoid_: login, session, auth

### Dotfiles

**Dotfiles**:
The person's terminal and tool configuration kept in one git repository, which the Dispatcher pulls from git and syncs incrementally to their Hosts as file-level symlinks under `$HOME`, leaving Hosts with a local authoring checkout of that repository untouched.
_Avoid_: config sync, profile, stow package

### Records

**Journal**:
The ordered record of committed events in a Thread. A client catches up from its last position in the same journal.
_Avoid_: history, log

**Transcript**:
A client's rendering of a Thread's journal and any response in progress.
_Avoid_: history, scrollback

### Views

**View**:
The interactive page a tool names for one of its calls, which each client that can show it renders on its own device.
_Avoid_: widget, MCP App, embed, artifact

**Visual**:
A page an agent publishes in a Thread. The Thread keeps every revision with a title and a text alternative, even after the turn ends.
_Avoid_: artifact, custom visual, render

**Surface**:
A display the person's device is connected to, on which the app shows part of what the device has, read only, while the device stays where the person types and answers.
_Avoid_: companion, second screen, external display, mirror, cast
