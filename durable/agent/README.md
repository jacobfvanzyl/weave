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
| Ctrl+F | Search. Enter advances to the next match and Esc closes search. |
| Page Up and Page Down | Scroll. Ctrl+End follows new messages again. |
| Ctrl+C | Cancel staging or upload first. Otherwise stop the active turn. A command that already started can leave partial effects. |
| Ctrl+D | Detach. The Thread keeps running. |
| / | Show commands, including /help and /usage. Use // to send a leading slash. |

### Files in a message

In the Mac Rex viewer, capture a selection to the clipboard with
**Control+Shift+Command+4**. Press **Ctrl+V** in the message composer to
attach it alongside any text you have typed. Repeat for more screenshots.
You can also use `/paste` in an empty composer. **Command+V** still pastes
text. The viewer reads images from its own computer only when requested.
In a terminal without a supported local clipboard, use `/attach PATH`.

Use `/attach PATH` once per file. Spaces in the path are fine. The path
belongs to the computer running the viewer. Use `/files` to review the
numbered list, `/remove 2` to remove one or `/remove` to clear it. Each
file is a private local snapshot. Changing or deleting the source leaves
the draft intact. Type your message and press Enter to upload the files
and send them together. Ctrl+C during a transfer cancels it and keeps the
existing draft. A disconnected upload starts over on your next explicit send.

The personal Agent streams originals into the Thread's private PandoFS
blob store on the service computer. The Thread keeps references alongside
the journal, independently of the checkout, Sandbox and viewer. Back up
`threads/<id>/objects` together with `pi.sqlite`. The blobs use local disk
space and have no automatic expiry or remote replication. File contents may
go to the model provider. Avoid sensitive files.

- Short UTF-8 files share a 32 KiB inline budget per message. The agent
  can read other text in pages and search for a literal string.
- PNG, JPEG, WebP, GIF, HEIC/HEIF, AVIF and TIFF images get PNG previews
  up to 2,048 pixels on the long edge. The initial message can include
  up to 8 MiB of encoded previews. Other frames and previews are available
  on request. Text-only models receive a placeholder. Switching back to a\n  vision model restores previews. Conversion errors leave the original intact.
- PDFs support text extraction and rendered images by page. Ask for a
  rendered page if a scan has no embedded text.
- The agent can read original bytes in pages, including archives. Attaching
  an archive does not extract it or put anything in the checkout.

The private composer accepts up to 4 Mi UTF-16 code units including JSON
framing and file references. Original bytes travel separately in chunks.
Available disk space, decoder resources and provider context limits apply.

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
private workspace receipt. Use the left and right arrows to page through
large edits and command output. Patches open on the first changed page.
Historical receipts can still have missing or truncated details. No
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
weave agent new /path/to/checkout --effort high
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
reattachment and service restart. They leave the checkout, permissions
and other Threads unchanged.

Weave verifies the default model with one request using its own Sign in
with ChatGPT grant. The picker intersects the account catalogue with Pi AI's
Responses models and their supported efforts (`low`, `medium`, `high`,
`xhigh` or `max`). Opening a picker makes no inference request. A listed
model can still be refused by the provider. Weave never falls back to a
different model, API key or vendor CLI login.

Personal Weave Agent Threads have no Weave cap on model requests per turn,
output tokens per response or streamed reply bytes. This includes existing
Threads. Use `/usage` to inspect model calls and reported token usage.
Summaries and retry attempts count as model calls. Each arriving response
chunk resets a four-minute inactivity timer. Explicit HTTP 429 and 503
refusals allow three retries with exponential backoff. Longer Retry-After
delays (over one minute) are left to the user. An uncertain POST or broken
stream is never automatically retried. Provider and context limits apply.
Use Ctrl+C to stop active work. Detaching leaves it running, including in
YOLO mode. If a turn fails with saved assistant text, the viewer marks it
**Incomplete**. Check Activity for work that already ran.

- Project guidance is pinned when it first enters the Thread. The initial
  folder selects the chain from the root, preferring `AGENTS.override.md`,
  `AGENTS.md`, then `CLAUDE.md` per directory. The prompt includes up to
  48,000 bytes of guides, flags truncation and asks for nearer instructions
  before editing. It lists local `.agents/skills` and `.pi/skills`
  descriptions from simple single-line front matter. More metadata is available
  through `weave_read` with `skillsOffset`. The model reads skill
  bodies on demand. Start a new Thread to refresh this context.
- Listing, literal search, glob, stat and offset reads omit private and
  generated paths under [the shared path policy](../../pandofs/paths.json).
  Continue reads at the returned byte offset and lists, globs and searches
  at the returned result offset. File helpers report progress during scans
  and are stopped after 30 seconds without progress.
  File tools reject traversal, symlinks, multiply linked files and binary
  text. A patch replaces one exact match. Creation and replacement use a
  sibling temporary file. Revisions are local metadata fingerprints including
  Git state. A changed index can invalidate an approval. Re-read before
  retrying. Avoid concurrent external writers. There is no filesystem-wide
  transaction with another editor.
- Shell permission is broader than file-tool access. Shell commands can read
  and write **all** checkout contents, including ignored files and `.git`.
  Each gets a fresh non-login Bash, a private scratch HOME and TMPDIR, system
  tools on `/usr/bin:/bin` and no wall-clock deadline. The Thread saves
  combined output as text in private SQLite pages. The model receives a
  first page and can fetch the rest through `weave_read` with `outputId`
  and `page`. Large outputs and edit snapshots use disk space. Monitor
  long commands and stop runaway jobs with Ctrl+C.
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
the Rust `weave-runtime` helper, libseccomp 2.5.5, Landlock ABI 4 and a
systemd user manager with lingering enabled. ABI 3 or newer is required.
The helper fails closed without its restrictions. A systemd user manager
that exits at logout cannot keep the service running after the last login.
Use the repository's [build guide](../../docs/agents/builds.md) and run
from the root of a committed revision. The installer builds its JS bundle
from `HEAD` with the locked dependencies. Build the matching native helper
from the same revision before running the installer or source tests. The
installer copies it beside the bundle. Each Project request and each Linux
media preview starts a fresh restricted process.

```sh
npm ci --prefix durable --ignore-scripts
cargo build --release --locked --manifest-path compute/runtime/Cargo.toml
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
in an owner-only directory (0700). The unit shares CPU by weight (75), starts reclaiming memory at 40%
of machine RAM and bounds the service and commands together to 50% of RAM
and 512 tasks. Tune these per placement with a systemd drop-in. Sandbox
processes retain a 512 MiB individual file size limit and 1,024 descriptors. Restarting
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
