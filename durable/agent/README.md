# Weave Agent

Open a terminal on the service computer as the owner. Start in a **trusted,
standalone Git checkout without secrets**. A project grants access to that
checkout's root, even if you start in a subdirectory. Project instructions,
prompts, file contents and command results can go to the model provider.
New writable Threads default to **YOLO**. Edits, patches and shell commands
run without confirmation, even while detached. Shell commands can change
everything in the checkout, including `.git` and ignored files.

Choose `--review` to approve each change and shell command or `--read-only`
to omit them. The service saves this choice at creation. Existing Threads keep
their permissions across reattachment and restart. Check the mode with
`weave agent list`. Questions still wait for your answer in every mode.

```sh
weave agent status
cd /path/to/checkout
weave agent --tui --effort high
weave agent attach THREAD_ID --tui
```

## Focused Thread

The full-screen view works in an ordinary terminal or a Rex terminal Block.
Replies stream into the conversation with Markdown formatting while the
editor stays pinned. Scroll up to pause following, then use Ctrl+End to
catch up. During work, the latest update gives way to the next one or the
final reply. Completed replies, questions and answers stay in the
conversation. Open Activity for earlier updates, tools,
decisions and saved results. Rex owns Project navigation, Sessions, tabs,
splits and other views of the checkout.

| Key | Action |
| --- | --- |
| Enter | Send when idle. Steer the current turn while it runs. |
| Tab | Switch between steering and queuing, or accept an open completion. Confirm a changed destination before sending a stale draft. |
| Shift+Enter or Ctrl+J | Insert a newline. |
| Ctrl+O | Toggle Activity. Use ↑ and ↓ to select a row, Enter for details and Esc to go back. |
| Ctrl+R | Open the current question or review. Enter sends an answer. Ctrl+Y allows the displayed operation and Ctrl+N denies it. |
| Ctrl+T | View the queue. Ctrl+X withdraws a selected follow-up only while it is still queued. |
| /model or Alt+M | Choose a model for this Thread. Alt+M preserves the draft. |
| /effort or Alt+E | Choose reasoning effort. Alt+E preserves the draft. |
| /output | Check the response limit. Use `/output 16384` to set it while idle. |
| Ctrl+F | Search. Enter advances to the next match and Esc closes search. |
| Page Up and Page Down | Scroll. Ctrl+End follows new messages again. |
| Ctrl+C | Stop the active turn. A command that already started can leave partial effects. |
| Ctrl+D | Detach. The Thread keeps running. |
| / | Show commands, including /help and /usage. Use // to send a leading slash. |

The editor saves drafts on **the computer running the viewer**. Ordinary
`--tui` uses `$WEAVE_AGENT_HOME/viewer`. The [Mac viewer](rex.md) uses a
private local directory beside the forward. Drafts are plain text in
owner-only SQLite storage, scoped by installation and Thread. A second
view cannot silently overwrite a newer draft. Answers belong to a specific
request and are separate from the message being composed.

Losing a connection reattaches after the last complete AG-UI batch. Losing
an acknowledgement checks the original receipt by generation, key and
command fingerprint. The viewer never automatically repeats a submission,
approval, cancellation or tool. If the receipt is missing, check the Thread
and actual effects first. Ctrl+G clears the warning without resending.

Activity loads details only on request. An edit shows the saved before and
after content when captured. Shell details use the original Pi call and
bounded workspace receipt. Some operations have no saved details. No
command is re-executed and no checkout file is read to reconstruct a diff.
Treat commands and output as private. The ordinary transcript contains
only public summaries of tool calls.

## Line client and scripts

Without `--tui`, the existing line client keeps its original controls.
Use `/model` or `/effort` to list choices, then supply a value on the same
line as the command to change it.
Enter a task. Text during a run queues a follow-up. `/steer TEXT` intervenes
in the active turn. Review the full JSON arguments and use the exact ID
printed by the terminal, e.g. `/approve 39`, `/deny 39` or
`/answer 42 Only the client`. Use `/usage` for totals, `/stop` for the current
turn, or `/stop TURN` for a specific active or queued turn. Ctrl-C cancels
active work. Ctrl-D, `/detach`, closing the terminal or losing the viewer
leaves the service running.

```sh
weave agent list
weave agent attach THREAD_ID
weave agent new /path/to/checkout --review
weave agent new /path/to/checkout --read-only --prompt 'Explain the test layout' --detach
weave agent new /path/to/checkout --effort high --requests 60 --output 16384
```

`--detach` prints the ID. `list` and `status` accept `--json`. A new terminal
replays the public transcript. The [client](client.ts) can also reuse its
AG-UI Transcript and resume after the last complete batch. If a connection
breaks after submission, reattach first. Programmatic clients can retry the
same turn, key and payload for the original receipt. Never repeat an
uncertain operation without checking its effects. Cancelling after launch
can leave a partial change.

`weave-agent` is the same client as `weave agent`. Rex can launch it in a
terminal Block. This example uses a local Rex server on the service computer.

```sh
rex new coding --cwd "$PWD" --shell=none -- "$HOME/.local/bin/weave-agent" --tui --effort high
```

## Model and project permissions

New Threads start with `gpt-6.3-astra` and medium effort unless you choose
another effort at creation. In the full-screen view, type `/model` or
`/effort` and press Enter. Use ↑ and ↓ to choose, Enter to apply and Esc
to cancel. You can also type a value directly, such as `/effort high` or
`/model gpt-6.3-astra`. If the new model cannot use your current effort,
choose a compatible effort before the pair is saved.

The header shows the current settings. During a turn, a separate **Next
turn** line shows a pending change. A steer, tool approval or answer
continues the active turn with its original settings. The next turn,
including an already queued follow-up, uses the new pair. Settings survive
reattachment and service restart. They leave the checkout, permissions,
request budget and other Threads unchanged.

Weave verifies the default model with one request using its own Sign in
with ChatGPT grant. The picker intersects the account catalogue with Pi AI's
Responses models and their supported efforts (`low`, `medium`, `high`,
`xhigh` or `max`). Opening a picker makes no inference request. A listed
model can still be refused by the provider. Weave never falls back to a
different model, API key or vendor CLI login.

New Threads default to 24 requests per turn and 32,768 output tokens per
response. Existing Threads retain their settings. Use 1–128 requests and
256–32,768 output tokens. The owner can set `/output N` in either client
when the Thread has no active or queued work. The setting survives a restart
and leaves the request limit and permissions intact. Pi's blocking context
compaction uses the same request budget. The plan endpoint does not accept
a server-side output cap. Weave bounds streamed bytes, checks final reported
usage before accepting a tool call and disables request retries. The provider
can count tokens already generated before interruption. Any Pi catalog cost
estimates are not a billing statement.

The stream guard allows four UTF-8 bytes per configured output token
(131,072 bytes by default). A response can hit this limit before the provider
reports token usage. If a turn fails with saved assistant text, the viewer
marks it **Incomplete**. Check Activity for work that already ran. To continue
a long reply, ask for the next section in a shorter message.

- Project guidance is pinned when it first enters the Thread. The initial
  folder selects the chain from the root, preferring `AGENTS.override.md`,
  `AGENTS.md`, then `CLAUDE.md` per directory. The prompt includes up to
  48,000 bytes of guides, flags truncation and asks for nearer instructions
  before editing. It offers up to 64 local `.agents/skills` and `.pi/skills`
  descriptions from simple single-line front matter. The model reads skill
  bodies on demand. Start a new Thread to refresh this context.
- Listing, literal search, glob, stat and offset reads omit private and
  generated paths under [the shared path policy](../../pandofs/paths.json).
  File tools reject traversal, symlinks, multiply linked files and binary
  text. A patch replaces one exact match. Creation and replacement use a
  sibling temporary file. Revisions are local metadata fingerprints including
  Git state. A changed index can invalidate an approval. Re-read before
  retrying. Avoid concurrent external writers. There is no filesystem-wide
  transaction with another editor.
- Shell permission is broader than file-tool access. Shell commands can read
  and write **all** checkout contents, including ignored files and `.git`.
  Each gets a fresh non-login Bash, a private scratch HOME and TMPDIR, system
  tools on `/usr/bin:/bin`, 180 seconds and up to 32 KiB of combined output.
  Use Git and local tests there. Prepare dependencies before starting.
  Home-directory tools such as a private rustup installation are outside
  this grant. Landlock and seccomp restrict access to the checkout, scratch
  and selected system paths, deny network sockets and restrict signals and
  metadata changes. Some builds, Git operations, process management and
  tests that require a writable global `/tmp` will fail. The boundary can
  expose filesystem metadata and assumes a trusted single owner. Keep
  hostile code, sensitive files and vendor profiles out. Use `--read-only`
  to omit edits and shell entirely.

## Install and operate

The pilot was exercised on x86-64 Linux with Bash, Git, Node 26 at `/usr/bin/node`,
Python 3 at `/usr/bin/python3`, libseccomp 2.5.5, Landlock ABI 4 and a
systemd user manager with lingering enabled. ABI 3 or newer is required.
The helper fails closed without its restrictions. A systemd user manager
that exits at logout cannot keep the service running after the last login.
Use the repository's [build guide](../../docs/agents/builds.md) and run
from the root of a committed revision. The installer builds its JS bundle
from `HEAD` with the locked dependencies.

```sh
npm ci --prefix durable --ignore-scripts
durable/agent/install
systemctl --user daemon-reload
systemctl --user enable --now weave-agent.service
weave-agent status
weave-agent login
```

For the optional Rust subcommand, build `cargo build --release --locked -p
weave-cli` and run `durable/agent/install target/release/weave`. This saves
the existing regular CLI under its SHA-256, prints the backup path and
installs the new binary beside the client. The client also works on its
own. Keep `~/.local/bin` on PATH. An update needs a service restart.

`login` prints a short-lived loopback link and an SSH local forwarding
command. For a remote browser, forward the printed port to the service
computer before opening the link. Keep the link and callback private. Use
`weave-agent check` to inspect verification. An attempted inference check
is spent even if its outcome was lost. `weave-agent logout` removes the
local grant and requests revocation. Renewal stays in the private account
database. A replacement sign-in must match the original account identity.

```sh
systemctl --user status weave-agent.service
systemctl --user restart weave-agent.service
weave-agent status --json
systemctl --user stop weave-agent.service
systemctl --user start weave-agent.service
```

The service runs independently of T3, Rex, a Host and the Dispatcher.
Its only client endpoint is `~/.local/state/weave-agent/agent.sock` (0600)
in an owner-only directory (0700). The unit limits the service and all
its commands together to 175% CPU, 2,304 MiB of RAM and 160 tasks. Restarting
the unit removes its temporary command directories. For a foreground installation, run
`weave-agent serve`. Set the same absolute `WEAVE_AGENT_HOME` for foreground
server and clients to use a separate state directory. Never share it across
owners. Wait for `status` after startup. The native directory holds creation
keys, project bindings and activity summaries. Each Thread has one locked
SQLite Pi store. It owns the loop, journal, inbox, decisions, cancellation
and receipts. The sandbox provider keeps operation claims in that store.
Startup reopens the Threads, including pending approvals. A started effect
without a completion receipt stays unknown. Prefer restarting at a decision
or when idle. The separate [Worker placement](../cloud/README.md) remains
available through its own deployment.

### Roll back

To revert the service, stop it and repoint the release link to a compatible
installed version. Preserve the private state and account. For a first
installation without a previous version, disable the unit and skip the
link change. Only restore the saved CLI if this installation replaced it
and no later update has superseded it.

```sh
base="$HOME/.local/opt/weave-agent"
systemctl --user disable --now weave-agent.service
# If returning to an earlier compatible release
ln -s "$base/releases/$PREVIOUS_SHA" "$base/current.rollback"
mv -Tf "$base/current.rollback" "$base/current"
install -m 600 "$base/current/weave-agent.service" "$HOME/.config/systemd/user/weave-agent.service"
cp "$HOME/.config/systemd/user/weave-agent.service" "$base/unit.previous"
systemctl --user daemon-reload
systemctl --user enable --now weave-agent.service
# If restoring the original CLI, set BACKUP to the path printed by install
install -m 700 "$BACKUP" "$HOME/.local/bin/weave.rollback"
mv -Tf "$HOME/.local/bin/weave.rollback" "$HOME/.local/bin/weave"
```

The [Agent Zero comparison](../../prototypes/agent-zero/README.md) documents
the isolated exercise, including differences from ordinary interactive operation.
