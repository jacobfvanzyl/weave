# What you can do in Weave today

18 December 2026 · [WVE-310](https://linear.app/jacobfvanzyl/issue/WVE-310) · [WVE-299](https://linear.app/jacobfvanzyl/issue/WVE-299)

**Start with the work.** Open a Thread on either device, choose **Thread resources**
in its header and select a Working Tree. Leave the Environment on **Files only**
to avoid compute. To run commands, choose an Environment and either **Automatic**
or a named Computer. Review the actual execution target before approving. Use
**Processes → New Process** to start a separate job or Terminal.

This is the paired MacBook and iPad Air development pilot. The Dispatcher, Pi
Durable service and isolated Linux compute service run separately on the
homelab. The MacBook and homelab also run Hosts. A Host can show a Session
without being offered as a Computer. The old Fly Host stays offline.

## What changed

Start from **Home** or **⌘K**. Questions and approvals open at the
original request. A named Bot appears once. Threads without a Session,
independent Processes, Projects, Sessions and local note titles are also
searchable. Visible Home and Search refresh the owner listings every
15 seconds. Other foreground views refresh every minute. The device
checks again on focus and reconnect. The listing can lag a change on
another device, so the conversation checks the request before showing
controls. See [Daily work](../../app/docs/specs/wve-276-daily-work.md).

The owner picker reads complete eligible combinations from the authority. On
this installation **Pilot sample** has three Thread choices. Its `pilot`
Environment offers automatic placement or an explicit `homelab-pilot` pin.
Both currently resolve to the one Linux Computer. The third choice is files
only. A Process needs execution, so the standalone picker has two choices.
A separate Mac Computer, another tree, import and real credentials require
further work. The multi-tree and multi-Computer examples in client tests use
synthetic providers.

A Thread follows its home or personal defaults until you pin it. **Pin to
Thread** also works when the displayed values equal the defaults. A pin
survives a move. Returning to defaults removes it. The menu is shared by
Thread ID across devices. A second device that is still editing the old
menu must review the fresh one. Changing the selection leaves drafts,
published answers, earlier approvals and running Processes in place. A file
review bound to the old selection closes. On revocation a pin cannot silently
change to another target. A selection alone starts no Computer.

## Reachability

Read each row from left to right. The CLI column distinguishes ordinary
commands from an internal service or a library. The Pi column describes
the actual authority of a personal Thread. An Application or Template may
restrict it further. “Proposed” identifies work outside this delivery.

| Area | Capability | MacBook and iPad | Rust CLI and native API | Pi | Boundary |
| --- | --- | --- | --- | --- | --- |
| Find work | Home and search | Threads, decisions, Processes, Projects, Sessions and local note titles | Owner directory, Process listings and Host inbox | Scoped lists only | Matching runs on-device. Note text and drawings stay out of the index. |
| Find work | Projects | Create and manage Projects and Host locations | `projects` lists, adds, clones, updates and removes | No Project administrator | A Project location on a Host does not grant a Thread access |
| Find work | Sessions and Blocks | Open a Session, share its layout and show a Thread or Process in a Block | Host protocol and terminal attach | No layout controls | A Block points to the work. Closing the view preserves shared work. |
| Find work | Worktrees | Host checkout and Git worktree actions | `projects` and `worktrees` | No Host checkout access | A Git worktree and a Working Tree have different lifetimes |
| Threads | Start and resume | New, reopen by ID, optional home and multiple views | `thread create`, `ls`, `inspect`, `events`, `set-home`, `detach-home`, `close` | List within scope. Parent can create a child. | The configured sample has no Session-backed grant |
| Threads | Conversations | Submit, queue, steer, cancel, answer and decide. Replay on reconnect. | `thread prompt`, `steer`, `cancel`, `answer`, `decide`, `run` | Can ask and wait. Parent can prompt or cancel a child. | Needs you links to the original question or approval. The Thread checks the exact proposal. |
| Threads | Models and reasoning | Uses the installed configuration | Immutable Template versions and `thread use-template` within granted settings | Cannot change the provider grant | Subscription pilot uses GPT-6.3 Astra with medium reasoning. No app picker yet. |
| Threads | Templates and Bots | Open a Bot as a named Thread | `template list/show/create/revise` and `bots list/add/show/send` | No Template or Bot administration | A Template constrains tools and placement. A Bot keeps its own Thread ID. |
| Threads | Schedules and webhooks | Schedule a native Thread or run it now | `schedules`, `rules`, `edge` and signed ingress | Receives queued prompts | Dispatcher triggers remain separate from the model loop |
| Threads | Delegation | Related Threads, status and review in the conversation | Owner can inspect a child by ID | Parent delegates via `weave_api` | A child cannot delegate. It inherits no pin or home. Check separately granted defaults. |
| Files | Working Tree selection | Choose an allowed tree and relative directory, pin or follow defaults | `thread resources`, `thread use-resources` | Works within the effective grant | One sample tree. No unrestricted directory browser. |
| Files | Import and administration | No catalog manager yet | TypeScript catalog has preview, approval and import for refs, dirty checkouts and folders | No import or grant administration | Synthetic fixtures. Keep personal projects outside development storage. |
| Files | Read, search and review | Browse, mention, open a file, inspect changes and cite lines | Native owner resource reads. Host Git tools address a different filesystem. | List, stat, read, glob, search, history and diff | Tree reads check the selection before and after I/O |
| Files | Edit and publish | Review proposed edits, inspect the outcome and discuss changes | Scoped file service and replica integration | Checkpoint, edit, patch, rename, delete and restore | Direct edits need no Computer. Publication and replica application are distinct. |
| Files | Sync and recovery | Process publication status and blocked outcomes | Replica and catalog recovery APIs in the integration | No conflict administration | Proposed device view of unsent edits, exact application, conflicts and rescue copies |
| Files | Visuals and attachments | Attach images or documents, inspect published media, reopen older Visual revisions | Private resource reads on the native channel | `html_preview`, `html_render` and `weave_media` | Only explicitly shared content is published. Older artifacts retain their own identity. |
| Compute | Environment and Computer | Choose an Environment and Automatic or a Computer for a Thread or new Process | Owner menus and `process.plan` or `start --plan` | Sees execution tools. Cannot enumerate or change grants. | One Linux target. Changing a choice never moves existing work. |
| Compute | Environment setup | Inspect the selected Environment version and launch proposal | Provisioning policy and trust checks in the runtime | No trust administration | No personal setup or Project-script trust editor in the pilot |
| Compute | Machine providers | Only authorized Computer offers appear | Rust Host, Docker and Sprite providers behind one execution contract | Uses `weave_shell` without selecting a provider | Joining the Mac or provisioning a Fly Host does not enroll a Computer |
| Compute | Commands and Processes | Start, review, inspect, resume output, stop and extend | `process start`, `ls`, `inspect`, `logs`, `background`, `stop`, `extend` | Fresh command or explicit background run, subject to policy | A standalone Process has its own choice and approval. Only fresh runs follow the turn. |
| Compute | Persistent Terminals | Open a Process viewer or Block and take over input. Hand it back explicitly. | `process terminal`, `attach`, `input`, `handoff` and native resize | `weave_terminal` and scoped controls | A Host terminal Block has a separate lifecycle. Closing a shared Process view leaves it running. |
| Compute | Placement and cost | Read revision, target, price and deadlines in a plan | `process start --plan` and explicit approval | Cannot approve a switch to another target | Full cross-provider recovery and actual cost exercise is WVE-326 |
| Connections | Device pairing and Hosts | Pair, reconnect, open remote Sessions and available screens | `pair`, `devices`, `hosts`, `screens`, `daemon`, `dispatcher` | No device administration | The paired app speaks through the Dispatcher. A Host does not execute the model. |
| Connections | Service credentials | Existing connection and device controls | `connections`, `credentials` and Host-specific configuration | No vault, login or credential export | Separate device, service, model and Git grants |
| Connections | MCP and Git brokerage | No personal grant editor in the pilot | Broker integration tested against synthetic services | Scoped MCP tools when granted. Ordinary Git via an authorized transport. | No live broker grants on this pilot |
| Connections | Embedded agents | Paired app uses the native Thread identity for a conversation | Application bindings and client-tool policy through a private owner socket | Only declared actions and client tools | An embedded Application cannot open this personal resource picker |
| Coppermind | Offline capture | New note and Recent work before pairing. Text on Mac, PencilKit on iPad. | Rust library and app-local commands | No note access | No Project, Session, Host or Computer required |
| Coppermind | Save, recover and export | Local autosave, recovery, reopen and portable .cpr export | Tauri store, local journal and document codec | No note access | Current notes remain on that device. Physical interruption tests remain in review. |
| Coppermind | Local search | Titles in global search and before pairing, previews in Recent | Proposed device-only library with conditional revisions | No library scan | Cross-device sync remains separate under WVE-303 and WVE-304. |
| Coppermind | References, Canvas and notebooks | Proposed cell references, inline work, frozen answers and optional execution | Proposed scoped Page actions and independent work IDs | Only explicitly selected cells and permitted operations | WVE-305 through WVE-307. Opening a note executes nothing. |

## Coppermind

**Keep capture local.** New note and Recent must work before pairing and
while disconnected. The current [document library](../../coppermind)
round-trips text and ink in a self-contained `.cpr` with readable HTML and
Markdown. The [device store](../../app/src-tauri/src/notes/store.rs)
owns recovery. The iPad editor keeps the original drawing as well as its
portable rendering. Global search reads local IDs, titles and modification
times without loading previews, exporting notes, sending queries to Pi or
mounting a library on a Computer. Recent loads excerpts and thumbnails.

**Use a private library with per-note revisions.** Keep the device-only
Dispatcher boundary in [ADR 0046](../adr/0046-devices-save-notes-and-the-dispatcher-keeps-the-library.md).
One immutable package per revision, an expected predecessor, a retry key and a
receipt are enough for the first publication protocol. Store the acknowledged
base and unsent edits on the device. A stale base calls for a three-way
comparison by stable cell ID. Keep both versions on ambiguity, including
edits against deletion. Do not discard the base until recovery is safe.

### Concurrent edit experiment

I ran a local, unencrypted experiment against PandoFS
`2af95316191fea3a07f6231bbd7bdb2dcd8f7fc1` using a synthetic Page and
the sample drawing from [three-prints.cpr](notes-example/three-prints.cpr).
“Mac” and “iPad” here are two independent replica directories. No device
library or user note was used.

1. Start both replicas with the same 241,031-byte file. Edit the text cell in
   one and the ink caption in the other. Publish and synchronize. The storage
   layer reports one conflict at `study.cpr` even though the cells are disjoint.
   Restoring ancestor, local and remote reproduces all three inputs byte for byte.
2. In a separate history, require the previous head at publication. A stale
   publication fails without writing a conflict into that history. A small
   proof using the real codec combines the two independent cells. Competing
   edits to the same text cell stop for review and produce no output.
3. Publish the merged package against the current head. Repeating the same
   operation returns the same receipt. A fresh restore yields the identical
   241,037-byte package, including the original drawing and PNG.

The proof fixes cell order, titles and document identity. It does not cover
moves, simultaneous insertion, deletion, split cells, tombstones or interrupted
device saves. The current scoped PandoFS service also has an 8 MiB single-file
limit while a valid Coppermind package can reach 64 MiB. Full-directory
synchronization would move conflict handling to the wrong layer and make
some valid Pages impossible to transfer through that service. A private
storage adapter could reuse immutable objects and conditional publication
after size, authorization, encryption and recovery are addressed. Keep the
library out of ordinary Working Trees.

### Turning a thought into work

1. Capture a Page without setup. Select specific cells and review the exact
   text and media to share before starting or continuing a Thread.
2. Pin a live reference to the native Thread ID, generation and turn. Let
   interruptions and approvals resume that turn. Advance the saved answer
   only at an applicable completed reply. Freezing copies the exact reply,
   Visual revision and selected attachments visible at that instant.
3. Link a running Terminal by Process ID. A future notebook chooses a Working
   Tree, Environment and Computer and obtains its own approval before execution.
   Closing a Page leaves that shared Process alone. Reopening never executes a cell.
4. Grant a scoped operation on a particular note or cell only after review.
   File access, pairing, a Bot name and a shared Session imply no library grant.

See the updated [note plan](file-based-notes-in-weave.md),
[references](coppermind-weave-references.md) and [inputs](coppermind-cell-inputs.md).
These are proposals. WVE-302 still needs hands-on cold start, Pencil, lock,
kill, reopen and export checks before closing offline recovery.

## Architecture checks

* **One authority.** The [native contract](../specs/wve-309-thread-v2.md#resource-selection)
  and [paired AG-UI adapter](../specs/wve-338-paired-ag-ui.md) use the same
  Pi journal. The adapter presents a conversation. Resource management
  and Processes stay native. Changing a choice adds a private journal entry.
  Older clients receive no unfamiliar public field. The short-lived directory
  feature probe protects existing conversations during staggered upgrades.
* **Self-control.** The two release CLIs expose 37 [operations](../../protocol/api/catalog.json).
  In a synthetic copy of the installed personal service the parent has 14
  operations via `weave_api`, the child 10. Both have eight scoped Process
  operations, identity and Thread listing. The parent also has child creation,
  inspection, prompting and cancellation. A tool description does not grant
  access. The owner selects resources and answers approvals.
* **Legacy surfaces.** The runtime, Bot, trigger and CLI paths use native
  Threads. No ACP execution fallback is needed. [Earlier transcript types](../../app/src/chat/acp-transcript.ts)
  still support shared presentation and Host-era fixtures. The [work index](../../app/src/session/work-index.ts)
  uses explicit Thread and Process identities alongside Host requests.
  Host terminals, screens, Git checkouts and layout operations stay with
  their Host.
* **Evidence.** The new [authority tests](../../durable/test/resources.test.ts)
  exercise denied access, stale menus, missing offers, restart and pending
  approvals. [Paired client tests](../../app/src/host/native.host.test.ts)
  use the real Dispatcher. [UI flows](../../app/scripts/ui-check.ts) run across
  three sizes in WebKit and Chromium. The resource picker rollout verified
  both signed builds and both installed CLIs. For Home, the [directory
  tests](../../durable/test/overview.test.ts) cover recovery and pagination.
  [Search tests](../../app/src/components/home-search.test.tsx) cover
  decisions, lookup before pairing and local title privacy. These checks do
  not establish physical touch, Pencil, VoiceOver or system sharing behavior.

## Suggested sequence

1. **Choose resources** (implemented). Both clients share the choice.
   An earlier approval keeps its original target.
2. **Find and resume work** (implemented). Home and ⌘K use the
   [directory overview](../specs/wve-309-thread-v2.md#discovering-work-wve-310)
   and keep note search local.
3. **Configure a Thread** (WVE-310). Show the actual model, reasoning,
   Template version and eligible alternatives before the first prompt.
   Honor grant limits and keep the previous version on existing work.
4. **Manage inputs**. Surface Project import, Working Tree defaults,
   sync health and recovery before allowing new personal data. Let the
   person inspect Environments, Computers, Connections and exact grants.
5. **Prove portability** (WVE-326). Start on iPad, edit without compute,
   test on Linux, build on Mac, disconnect and recover. Exercise Docker and a
   disposable Sprite with controlled spending. Use synthetic trees until the
   separate PandoFS security and recovery work is accepted.
