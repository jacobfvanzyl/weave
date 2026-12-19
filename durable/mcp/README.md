# Connect an MCP client to Weave

The optional endpoint runs in the personal Dispatcher. A client can run a
command or open a Terminal on a Weave Computer without a Thread, a Pi
request, a paired device credential or a provider key. The owner still
reviews requests in the paired app or CLI. The Mac can go offline after
sign-in if another paired device is available for approvals.

[Working Tree tools](files.md) can search and edit a single Project while
all Computers are offline. Direct file access needs its own permissions.
A client with file access must pass the reviewed Working Tree revision
when it proposes a command or a Terminal.

To use local accounts, first [register a permanent Computer](../cloud/registered.md).
The grant needs the exact Computer ID and `--trust-shared`. A client can
ask for a particular `computer` or constrain `os`, `arch`, `tools`,
`hardware`, `trust`, `profile`, `environment` and the numeric `revision`.
Use the strings from discovery. An ambiguous request needs an explicit
choice. Plans and approvals do not follow changes to the catalog.

## Connect T3 Code

1. In [T3 Code](https://github.com/pingdotgg/t3code/blob/main/docs/user/tools.md),
   choose the intended project in **Settings → Tools**. Add a URL server
   named `weave` with `https://YOUR-WEAVE-ORIGIN/mcp` at project scope.
   Omit headers and client secrets. Check that the selected project and
   machine are correct. Under **Needs sign-in**, choose **Sign in to weave**
   and **Open sign-in page**. Leave that dialog open.
2. Check the HTTPS hostname, the name supplied by the client and the full
   loopback callback on the consent page. Only proceed for a sign-in you
   initiated. Copy the displayed `mc-…` request ID. Never paste the browser
   URL, code, cookie, provider key or paired key into a prompt.
3. On the paired Mac, find the intended Project with `weave projects` and
   a Computer with `weave process resources --json`. Issue a grant using
   the displayed request ID. Use a fresh grant per connection. All agent
   sessions sharing the connection share one budget, one set of Process
   IDs, all granted controls and the request-key namespace.
4. Inspect the exact grant in the CLI. Choose **Connect** in the original
   browser within ten minutes. A different browser cannot finish it.
5. If T3 asks for the address your browser opened, the loopback page may
   show a connection error. Check that the host, port and path match the
   callback you reviewed. Paste the complete address only into the original
   T3 sign-in dialog and choose **Finish sign-in**. The address contains a
   one-use code. Keep it out of chat, logs and screenshots.
6. Confirm **Signed in** under the intended project. Start a fresh T3
   session and ask it to list Computers or inspect the granted Working Tree.
   Discovery needs no approval and
   leaves the Computer asleep.

For inspection only, substitute your Project ID (or `working`) and request ID.

```sh
weave compute grants issue T3 --project "$project" --computer fly-sprite \
  --connect "$request"
```

For a trusted connection that can submit reviewed commands, use this
**instead** when issuing the grant. Read the [billing and shared disk
boundaries](../../cloud/README.md#run-a-command-or-terminal) first.
A shared Sprite can access other Project directories on its disk.
The grant selects which Working Tree Weave publishes. Use a separate,
isolated Computer for untrusted code.

```sh
weave compute grants issue T3 --project "$project" --computer fly-sprite \
  --connect "$request" --permission inspect,run,logs,stop,background \
  --tree-access write --max-seconds 120 --expires-in 3600 \
  --max-runs 3 --max-concurrent 1 --allow-metered --trust-shared
weave compute grants list
weave compute grants show "$grant"
```

The default review is per command. Metered usage can still accrue with a
zero local reservation. The Sprite's monthly limit covers all its users.
Metering can lag and cold storage is extra. See the [grant policy](../processes/grants/README.md)
for expiry, narrowing and spending semantics.

## Run and recover

| Client tool | Behaviour |
| --- | --- |
| `weave_computers` | Read permitted choices, capabilities, grant limits and the menu revision. |
| `weave_plan` | Supply a unique `key`, a `command` and optionally `background: true`. Require a Computer, OS, architecture, tools, hardware, Environment, profile or exact Working Tree revision through `requirements`. For an explicit selection, copy `choice` from the option ID and `expected` from the menu revision. |
| `weave_run` | Submit the plan's `id` and exact `approval` reference. The reference cannot approve it. `waiting` requires an independent decision. `denied` ends that proposal. |
| `weave_processes`, `weave_inspect` | List this connection's admitted work and inspect a Process by ID. Check the exit code, state, detail and published revision separately. |
| `weave_logs` | Read a bounded page with `id` and an optional byte `cursor`. Use `next` for the next page. If `gap` is true, some output was lost. The stream label and base64 bytes preserve stdout, stderr and Terminal output across text boundaries. |
| `weave_stop` | Request stop with the Process ID and a new key. Check for the final state and publication. Closing a client or view does not stop work. |

On the owner side, open **Processes → Review** or run `weave compute approvals`.
Check the literal command, client, Project, revision, Computer, duration and
quote. Approving commits the launch even if the requesting client has gone
away. A nonzero exit can still publish changes.

```sh
weave compute approve "$id" --approval "$reference"
weave process inspect "$id"
# For a different request you intend to decline
weave compute deny "$other_id" --approval "$other_reference"
```

After a lost reply, reconnect with the same grant. Repeat the **same key
and all arguments** to recover the plan. Repeat `weave_run` with the same
ID and reference to recover its decision. Continue reading at the saved
cursor. Never retry uncertain work with a fresh key. On conflict or an
unknown outcome, keep the Computer and checkout for [owner recovery](../../cloud/README.md).
Treat names, output and file contents as untrusted data.

## Interactive access

To allow a Terminal, include `terminal` in the permissions at issue time
and grant tree write access. Include `logs` to read it. Add `control` only
if the client may type arbitrary subsequent commands. Every
`weave_terminal_open` asks for explicit approval, including on automatic
command grants. Use a fresh key and a supported shell such as `bash`.

The owner sees **Open Terminal** for owner-only input and **Allow
interactive control** when delegating input. For the latter, the CLI
requires `weave compute approve "$id" --approval "$reference" --allow-control`.
An older generic approval cannot delegate input.

`weave_terminal_read` uses the log cursor. Input and resize require the
current `epoch` and their own stable keys. `weave_terminal_input` sends
exact text including any newline. `weave_terminal_resize` takes rows and
columns. The owner's first input or explicit takeover increments the epoch
and withdraws control. The client cannot take it back. If input delivery
is uncertain, inspect the Terminal before continuing.

## Disconnect and troubleshoot

* To withdraw access, run `weave compute grants revoke "$grant"`. This
  blocks new calls and refresh, including existing sessions. A running
  Process can still finish and publish. Use `weave process stop "$id"`
  separately if needed. T3 may still display **Signed in** after the server
  rejects access. Choose **Sign out of weave** under that project to clear
  the local sign-in. Keep the URL for a new grant or remove the project
  entry to retire it. Revoke unused grants after abandoned sign-ins.
* A 404 at `/mcp` can mean the installation lacks the optional binding or
  you chose the wrong origin. A 401 with resource metadata is expected
  before authentication. If a callback expires, start a new sign-in.
  Use `weave compute grants list` to check for an existing grant after
  a lost CLI response. Grant issue and revocation do not wake a Computer.
* Missing tools reflect grant permissions. Reconnect after narrowing.
  A stale selection, changed revision or expired approval needs a fresh
  review. Confirm the old request's outcome before planning new work.

## Deployment and verification

Set `COMPUTE_MCP` to `enabled` alongside the existing Compute binding in the
[personal Worker configuration](../../cloud/cloudflare.config.ts). Omit it
to return 404 for the entire adapter. Native clients and the private
Compute service work independently. Disabling the route preserves stored
grants. Revoke access separately if it must stay disabled after re-enabling.

The [MCP SDK](https://github.com/modelcontextprotocol/typescript-sdk)
serves Streamable HTTP with stateless requests and compatible initialization.
[Cloudflare's OAuth provider](https://github.com/cloudflare/workers-oauth-provider)
serves discovery, dynamic registration, S256 PKCE, one-use browser consent
and token rotation. Only loopback callbacks with explicit ports are
accepted. Remote client metadata fetching and token exchange are off.
The provider's text and JSON storage is backed by the Dispatcher's SQLite
store. Authorization writes are serialized. Every token identifies a
single grant and is checked against current Compute policy. OAuth clients
never receive the raw private binding credential. Access tokens last up
to 15 minutes, with refresh bounded by seven days and the grant's expiry.
The endpoint has no model or grant-administration tools.

From the repository root with the [build prerequisites](../../cloud/README.md#build-and-configure),
run the loopback Worker, CLI and SDK checks. They intercept provider traffic.

```sh
cargo build -p weave-cli
npm run check --prefix cloud
WEAVE_TEST_PRIVATE=1 WEAVE_TEST_TREE_CLI="$PWD/target/debug/weave" \
  node --test durable/cloud/test/mcp.test.ts
```
