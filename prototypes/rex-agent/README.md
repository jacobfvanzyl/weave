# Weave Agent in Rex · WVE-378

A disposable experiment for [WVE-377](https://linear.app/jacobfvanzyl/issue/WVE-377).
Each Node service owns its Projects, Threads and Codex processes. The navigator
groups Projects across the reachable services. The production Weave app,
Host, Dispatcher and Pi Durable have no role in these interactions.
See [the two-machine evidence](evidence.md) for results and adoption limits.

## Run the rehearsal

From the repository root on the Mac, with Python 3.11+, SSH access to
`homelab`, Git, Node 24.24+ and signed-in Codex 0.179.0 on both machines,
and Rex 1.1.0-preview.2 on the Mac. Linux needs curl, tar and sha256sum.
Confirm `codex login status` privately on each machine first. The live
rehearsal uses real model quota and auto-approves only its disposable
fixture operations. The isolated Agent uses the installed Codex login
through stdio and never handles vendor tokens.

```sh
# Automated live run. Wait for PASS and normal exit.
python3 -u -B prototypes/rex-agent/lab.py homelab

# Or create an isolated Garden Session and use the additional interactive CLI.
python3 -u -B prototypes/rex-agent/lab.py homelab --interactive
```

The driver creates random private directories under /tmp, tiny Git checkouts
with a shared example.invalid origin, two unrelated folders, isolated Rex
homes and an empty config. It downloads the pinned Linux preview archive
and verifies its SHA-256 before extracting just rex. The Mac prints its
temporary Rex socket and Agent directory. It leaves your normal Rex app
alone. To inspect the Garden terminal from a second shell during interactive
use, replace the URL below with the printed one.

```sh
rex --autostart=false -S unix:///tmp/wx-REPLACE/rex.sock capture -s Garden --trim
```

Quit the foreground interactive CLI with `/quit` or interrupt the Python
driver with Ctrl-C. The driver stops the processes it created, waits for
the remote wrappers and removes the temporary directories. The live run
also tears down on assertion failure. A hard kill or loss of management SSH
can require manual cleanup of the two specific scratch directories.

## Use one installation without Rex

Run in a new shell. This creates a private disposable checkout and starts a
local authority in the background. Keep the printed PID for teardown.

```sh
cd prototypes/rex-agent
demo=$(mktemp -d /tmp/weave-local.XXXXXXXX)
mkdir "$demo/garden"
printf 'fern\n' > "$demo/garden/marker"
node agent.mjs init "$demo/agent" Local "$demo/garden"
node agent.mjs serve "$demo/agent" &
agent_pid=$!
echo "$agent_pid"
node navigator.mjs "$demo/agent" -
```

Use `/list garden`, then `/new CHECKOUT Call read_marker once and report its value`
with the eight characters after the plus sign. In the two-machine setup
the row chooses where Codex and the checkout live. Enter the displayed
`/yes REQUEST` or `/no REQUEST`. A read takes four seconds so there's time
to disconnect. Type plain text for another turn. On the Linux checkout,
try “Use commission_marker once to start the Mac child and report its reference.”

* `/list` detaches and refreshes the directory. `/open THREAD` accepts a
  unique displayed ID or the full installation UUID/Thread UUID. A second
  navigator can open the same Thread independently.
* `/stop` interrupts the current turn. Closing the terminal or typing `/quit`
  detaches. History stays at its owner.
* On ambiguous delivery, refresh with `/list` and use `/receipt OWNER KEY`
  with the full IDs in the error. The private sent-KEY file retains the
  original operation. A receipt establishes admission. Read the Thread for
  the outcome. An absent receipt leaves the result unknown. Never resubmit
  an operation to recover a view.
* Append `catalog` or `read THREAD` to the navigator invocation for JSON.
  The lab uses `decide REF TURN REQUEST yes|no KEY` for the one-shot Rex
  decision client. Pass full IDs and a new UUID for the operation key.

After quitting, stop the local service in that shell. Keep the directory if
you want to restart it with the same serve command and inspect history.

```sh
kill -TERM "$agent_pid"
wait "$agent_pid"
case "$demo" in /tmp/weave-local.????????) rm -rf -- "$demo" ;; esac
```

## How the pieces fit

* [Agent](agent.mjs) initializes a stable installation UUID and a checkout
  ID per directory. It matches simple credential-free Git origins across
  HTTPS and SSH. Use `/path/to/folder=GROUP` during init to force grouping
  or separate two clones. A matching name or Project gives no access.
* [Rex](rex.mjs) uses server.status and hosts.list, verifies the pinned
  Rex host ID at a private Unix endpoint and joins it to a forward named
  for that ID. The lab registers the SSH-carried Linux **Rex** socket
  with hosts.put. Run `node rex.mjs HOME LOCAL_REX_URL LABEL REMOTE_HOME`
  to hold a separate zero-window Session and forward the remote owner
  socket. Add `--reverse-grant` only for a trusted peer configured with
  complementary `serve HOME --accept SOURCE_UUID` on Mac and
  `serve HOME --delegate DESTINATION_UUID` on Linux. Terminate the
  forward process to release its Blocks. Re-run it after Session deletion.
* [Wire](wire.mjs) carries one newline-delimited JSON request per private
  connection. The owner socket accepts catalog, new, say, watch, answer,
  stop and receipt. The reverse socket accepts only offer and commission
  for the pinned source. Its single-use grant covers the first checkout,
  one fixed child prompt, one read, one turn and a 90-second deadline.
  The provider cannot choose a path, tool arguments, child prompt or target.
* [Authority](authority.mjs) saves state and command receipts together by
  atomic file replacement before dispatch. Each watch starts with a
  complete view and replaces history and live state together. The cursor
  can stay unchanged for a draft. A regressing cursor is rejected.
  [Navigator](navigator.mjs) reconnects read-only to the original owner.
* [Codex](codex.mjs) owns a separate ephemeral App Server session per
  Thread. It checks read-only policy, checkout and isolated dynamic tools.
  Unexpected server requests fail closed. The owner answers the original
  dynamic tool call, with no shell or inherited MCP tools available.
  A restarted Agent retains history and fences the lost provider session.

## Focused tests

The prototype runtime uses only Node built-ins. The AG-UI schema test
uses the repository's pinned Durable dependencies. With those installed,
run from the repository root.

```sh
node --test prototypes/rex-agent/agent.test.mjs
```

The live lab also runs the dependency-free subset on Linux. The tests
use a fake harness and temporary directories. See [lab.py](lab.py) for
the real provider, process, topology, failure and cleanup assertions.
