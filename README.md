# weave

Weave connects your devices to long-lived Pi Threads, terminals and Mac
windows. The Dispatcher routes your requests to Thread authorities and Hosts
and keeps your Projects. A Bot is a named Thread.

## The app

- Open **Home** to see what needs you, pin work or resume a conversation.
  Choose a question or approval to check the original request in its Thread.
  A Thread can have no Session, and a command can keep running when you close its view.
- Use **⌘K** to find Threads, commands, Working Trees, Projects, Sessions and local note titles.
  Try `type:thread is:waiting` or `type:command is:running`. Type `>wt` to start a
  worktree, `>ns` to start a Session or `>vd` to open a Virtual Desktop on a
  supported Mac. Press Return to choose.
- Put threads, terminals and live Mac windows side by side in a Session. The optional
  Mac helper can also add a dedicated display in your current login. Each viewer
  explicitly opens the view. Control starts off.
- Choose **New note** for an offline Coppermind Page or **Recent** for saved
  text and ink. Notes stay on that device. Pairing, a Project and a running
  Computer are all optional for capture.

See [Daily work in Weave](app/docs/specs/wve-276-daily-work.md) for the workflows,
permissions and keyboard shortcuts. The [app guide](app/AGENTS.md#commands) covers
building and pairing. To explore with sample data, run `bun install` and `bun run dev`
in `app/`, then open [Home](http://localhost:5174/?mock=home),
[a split Session](http://localhost:5174/?mock=desk) or
[the simulated desktop](http://localhost:5174/?mock=desktop).

## Local Weave Projects

Use [`weave-projects`](projects/README.md) to start a Project offline, save
local PandoFS versions and open Git branches in separate Working Trees.
The standalone library and CLI keep their own catalogue on this computer.

## Use the Rust CLI

Run `cargo build -p weave-cli` and use `./target/debug/weave` from this checkout.
Bare `weave` shows Dispatcher status. The app is the interactive client.

```bash
weave whoami
weave api list
weave api describe thread.prompt
weave thread ls
weave thread inspect "$id"
weave thread resources "$id"
weave thread prompt "$id" --key review-1 "Review the current changes"
weave thread events "$id" --follow
```

Native Threads require a Dispatcher with a v2 grant. They can run without a Session
or a compute Host. With a native directory, `weave thread create` returns a new
ID. See [native Thread controls](protocol/api/README.md) for home Sessions,
delegation, approvals, retries and replay.

In the paired app, open **Threads** in the sidebar. With a native directory,
choose **New** to start without a Session. From a Session, choose **Open a
Thread…** in New Block to view that same conversation. Removing the Block
or ending the viewing Session leaves the Thread running. **Close Thread**
stops it everywhere and keeps history readable.

Open **Home → Computers** on either device. Choose the Computer by name.
Leave **Computer only** selected for a command like `uname -sm`. Choose a
Working Tree to work on its files. **Run** attaches the tree on
demand. **Interactive Terminal** gives the command a PTY. Open the same
command under **Recent commands** to follow it from another device.

```sh
weave compute list
weave compute exec macbook -- uname -sm
weave compute exec homelab --tree "$tree" -- make test
weave compute commands
```

Pi and Bots use `weave_computers` and `weave_exec`. In **Thread resources**,
pin a Computer or choose **Pin files only** to disable commands. Each new
launch names one Computer. A pending approval keeps the exact target
you reviewed, even after the Thread moves. See [Compute](protocol/api/README.md#compute)
for attachments, command IDs, output and stop. [Computer registration](durable/cloud/registered.md)
makes a Mac or Linux account available alongside a private Sprite.
Host pairing and folder sync grant no execution rights.

For a checkout on another machine, the [standalone Compute CLI and MCP](compute/README.md)
can run a command without a Weave account. Configure a Computer and the
[optional directory adapter](pandofs/direct/README.md) once, then run
`compute exec macbook --here -- make test` at the checkout root. The
Computer gets a verified copy and the caller gets any edits back. Direct
sync leaves the hosted library alone. To use this registry from Weave,
run `weave compute direct list` or `weave compute exec macbook --here -- make test`.

For an interactive reply, try “Show the change from 12 minutes to 8 as a
Visual with a button to switch units.” Then ask to revise the second value
to 6. The chart stays with the first reply and shows the latest revision.
Use its version menu to see the original or expand it for a closer look.
If the page cannot load, its title and conclusion still appear in the
conversation. The Mac View menu and ⌘+ and ⌘− zoom the whole app.

You can search, quote, copy and return to a reply. Follow file links to the
current Working Tree and check reported edits against its changes before you
send a comment. An authorized Git checkout also supports branch comparisons
and commit history. Files you attach to a prompt are sent to the selected
model. See [what a paired view can read](docs/specs/wve-309-thread-v2.md#private-resources)
and the [Mac and iPad walkthrough](docs/research/2026-12-17-native-thread-visuals.md).

The home button sets, moves or detaches the Session for future work. Check
the target on each approval, especially after a move. The current test
Worker accepts synthetic Session IDs `a`, `b` and `files`. An ordinary Host
Session can display a Thread but cannot yet supply its working tree.

### Headless runs and Bots

To keep a conversation going under a permanent name, open a personal
Thread and choose **Thread actions → Turn into Bot**. From the CLI, use
`weave bots promote "$id" ReviewBot --key name-reviewbot`. Both keep the same ID,
history, queue, permissions and pending approvals. Optional standing
instructions apply starting with the next turn. Naming the Thread starts
no work. Add a schedule separately if you want one.

With a native directory, `weave run` starts a Thread and waits for its
reply. A Bot is a long-lived Pi Thread with a name and optional standing
instructions. Choose **New Bot** in the app’s Threads section or run

```bash
weave run --key summary-1 "Summarize the plan"
weave bots add Scout --instructions "Review changes for missing tests."
weave bots send Scout "Review the reconnect change"
id=$(weave bots show Scout | jq -r .threadId)
weave run --resume "$id" "Which test should we add first?"
```

All three ways of messaging Scout use the same conversation and approval
queue. See [headless results and retries](protocol/api/README.md#headless-runs-and-bots).

### Schedules and webhooks

In a native Thread, open the calendar to add a schedule or run one now.
A Bot name and its Thread ID address the same conversation.

```bash
weave schedules add daily-review --bot Scout --cron '@daily' -- "Review open changes"
weave schedules run daily-review
weave schedules occurrences daily-review --json
```

Use `--thread "$id"` for any native Thread. A signed webhook can also
[send to the same queue](protocol/api/README.md#schedules-and-webhooks).
No Host needs to be online to accept a prompt.

## Configure a Host

Use `weave daemon status` to inspect the machine service and `weave hosts`
to list computers joined to your Dispatcher. Hosts provide Sessions,
working directories, terminals and screens. Restarting a Host does not
restart a Thread. Closing a Block removes the view. Use `weave thread close`
to stop the Thread.

Pi Durable runs every Thread. Agent presets, ACP commands, vendor login
and automatic vendor credential renewal have been removed. Remove
`agents`, `default_agent`, `delegation`, `client_tools`, `host_tools` and
`mcp_servers` from
`$HOME/.config/weave/config.toml` (or the corresponding XDG path) before
restarting. Existing journals and encrypted sign-ins are left on disk.
Weave does not import them into Pi. Git credentials remain separate.

### Configured operations

A Host can offer fixed programs to authorized clients. It offers none by
default. The [local Worker harness](durable/native/README.md) uses fixture
files and compute and does not attach these operations to Pi. For example,
to configure a status check, add this on the target Host.

```toml
[host.operations.status]
program = "/usr/bin/git"
args = ["status", "--short"]
cwd = "/srv/example"
```

The program runs as the Host user. Choose trusted programs, arguments and directories.
Consider what code a build can run from that directory, and what its output could reveal
to the calling agent. Keep credentials out of arguments and output. The Host clears the
inherited environment and sets `PATH=/usr/bin:/bin` and `PWD`.

## Use the personal cloud installation

Already paired? Open **Home → Projects & files → New Working Tree**. Choose a
[Mac folder](cloud/README.md#import-a-mac-folder) or a [GitHub repository](cloud/README.md#github-import-and-git),
review the files, then choose **New Thread** in that tree. A folder import
is a one-time copy. Turn on [Folder sync](cloud/README.md#sync-a-mac-folder)
to keep working in the same directory on your Mac. [Projects](cloud/README.md#cloud-projects)
optionally group Working Trees. A Thread with no selection gets its own
Working Tree on the first file write.

See [Cloudflare setup and recovery](cloud/README.md) for pairing, private
Working Trees, a reusable Fly Sprite and the separate inference gate. Each
Working Tree publishes to its own SQLite-backed Durable Object and
[archives verified history](cloud/README.md#live-revisions-and-the-r2-archive)
to private R2 in the background. It can serve files while all Computers
are offline. See the
[incremental Working Tree measurements](docs/research/2026-12-18-incremental-working-trees.md)
for project sizes, transfer times, recovery and costs, and the
[installation checks](docs/research/2026-12-18-personal-compute.md)
for the model grant and device pairings.

To work from T3 Code, [connect Weave over MCP](durable/mcp/README.md).
On a trusted link, [publish a Git worktree](durable/mcp/files.md#publish-a-local-git-worktree)
from the machine with your clone and test that revision on a named Computer.
A [scoped grant](durable/mcp/files.md) can allow file access alone, or
let the same client propose commands on a Sprite and a registered Mac.

## Rehearse the cloud pilot locally

The [two-device rehearsal](durable/cloud/README.md#rehearse-the-handoff-wve-344)
runs the TypeScript Dispatcher and Pi Durable in workerd with no Hosts.
Use the [rendered handoff](durable/cloud/README.md#rendered-handoff) to
try the built app at MacBook and iPad sizes. It pairs two isolated clients
and follows one Thread through naming, approval and a published command result.

The rehearsal uses synthetic files, local R2 storage and simulated model
and Fly services. Keep personal data out of the unencrypted PandoFS
development profile. Keep the installed pairing separate. See the
[limits of the local rehearsal](durable/cloud/README.md#limits-of-the-local-rehearsal).

## This repository

The [native Thread authority](durable/native/README.md) lives in `durable/`.
TypeScript defines the [operations](protocol/api/README.md) and Thread
contract in `protocol/`. The app, CLI, Host and Dispatcher use the
[Host v4 machine protocol](docs/specs/wve-310-machine-rpc.md). Upgrade them
together. A v3 client cannot connect to a v4 Host.

The Rust workspace includes the Host, Dispatcher,
CLI, Host client, remote access, terminal holder, Coppermind and screen
test helper. [AGENTS.md](AGENTS.md) lists the components and
[CONTEXT.md](CONTEXT.md) is the glossary.

[The weave app](app/AGENTS.md), a client of the Host for the Mac, iPad and iPhone, lives in `app/`
(WVE-91). The optional [Mac screen helper](screen/AGENTS.md) lives in `screen/`.
The independent [mobile trackpad and Pencil tablet project](trackpad/README.md) lives in
`trackpad/` (WVE-81), with its own native build.

Decisions are in [`docs/adr/`](docs/adr/), the Host protocol's specs in
[`docs/specs/`](docs/specs/), and dated research in [`docs/research/`](docs/research/). The
repository-pinned Linear CLI is a separate install, `bun install --cwd .agents/tools/linear
--frozen-lockfile`; see [the tracker guide](docs/agents/issue-tracker.md).

Earlier iterations (the Portal Host Daemon, the Alpha app and their experiments) were retired in
[ADR 0014](docs/adr/0014-retire-portal-alpha-and-the-product-protocol.md) and are recoverable from
Git at commit `e30f6e93`; [ADR 0015](docs/adr/0015-bring-alpha-back-as-the-host-client-in-capacitor.md)
brought Alpha back as the app.
