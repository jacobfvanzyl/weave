# Connect an MCP client to Weave

Use one personal link for a client you trust with **all your Projects and
Computers**, including ones you add later. The client can search, read,
edit and delete [Working Tree files](files.md) while every Computer is
offline. It can run ordinary commands without asking again. Weave checks
the selected Computer, exact revision, spending limits and current access
each time. A Thread and a Pi request are unnecessary.

**Decide which sessions to trust.** Every session sharing the sign-in gets
the same access, command history and request keys. An environment-wide
T3 connection covers other T3 projects on that machine too. A command on
a [personal Computer](../cloud/registered.md) can reach anything the OS
user can access, including other files and locally available credentials.
Use a separate restricted OS account if you need a boundary. Direct edits
can reach any Mac folder you have attached for sync.

The connection cannot manage grants, devices or Weave's GitHub credentials.
Weave requires approval for a GitHub push and a separate decision to
hand over an interactive Terminal. An ordinary shell can still use
credentials available to its OS account. The native push check only
governs Weave's own Git operations.

## Connect T3 Code

1. In **Settings → Tools**, select the intended T3 project or environment.
   For a new server, add `weave` with URL `https://YOUR-WEAVE-ORIGIN/mcp`.
   Leave headers and client secrets empty. For an existing scoped session,
   first review outstanding work. Signing in again creates a separate
   grant. Existing grants stay as they are until revoked or expired.
2. Choose **Sign in to weave → Open sign-in page**. Leave that dialog
   open. Check the Weave hostname, the client name and the loopback
   callback. Only proceed for a sign-in you initiated.
3. On your paired Mac or iPad open **Home → Linked clients**. Enter the
   short code from the browser and choose **Review link**. Verify the
   client, give it a recognizable name and choose **Trust and link**.
   If you prefer limited access, use [a scoped grant](#scoped-access)
   instead of confirming personal access.
4. Choose **Connect** in the original browser within ten minutes.
   If T3 asks for the address opened after sign-in, check the loopback
   host, port and path. Even if the page could not load, paste the
   complete address into the original T3 dialog and choose **Finish
   sign-in**. Keep the address and codes out of chat and logs.
5. Start a fresh T3 session. Ask it to list your Projects, read a file
   and run a test on a named Computer. The link remains active until
   unlinked. Neither a weekly sign-in nor another grant per Project is
   required.

The same paired owner flow works from the CLI. The first command only
reviews the request. The second trusts every session with all Projects
and Computers. Return to the browser to finish sign-in.

```sh
weave compute link "$code"
weave compute link "$code" --name "T3 Cloud" --trust-all
weave compute links
```

To replace a scoped connection, finish or decline any old requests,
choose **Sign out of weave** in T3 and follow the sign-in steps above.
Unlink the old grant in Weave once the new client works. Signing out of
T3 alone does not revoke a connection on another device.

## Teach new sessions about Compute

Some clients choose a shell before they discover MCP tools. From the
repository root, run `node durable/scripts/compute-instructions.ts` to print
the short guide for the account running the client. Merge the output into
that account's existing agent instructions once. Keep project rules in
the project. The guide requires no credentials and names no computers.

The same guidance appears in the MCP handshake, tool descriptions and
`weave_computers({})` response, filtered by the connection's permissions.
The local controller and the hosted service have separate inventories.
Use `compute --json list` and `compute --json inspect NAME` before
[direct sync](files.md#run-directly-from-a-directory). The JSON includes
`lifetime`, `capabilities` and `directories`. Check file permissions too.
A hosted listing alone doesn't grant access to a local checkout. A new
session can discover both inventories without starting a remote command.

## Build from a local checkout

For a private checkout, prefer the direct path above. To share a hosted
copy, ask T3 to clone the desired branch on its own machine and
[sync around a command](files.md#run-from-a-local-git-worktree).
Install the Linux or Mac `weave` CLI and `weave-sync-engine` beside each
other on the machine with Git. The helper needs neither an owner pairing
nor registration as a Computer. The hosted server cannot read its disk.

> Run the test suite on a compatible Computer with weave_worktree_run.
> Include my tracked edits, bring changes back here and show me the exit
> code and Git diff.

For [upload only](files.md#publish-a-local-git-worktree), use `weave_publish`.

## Scoped access

In the browser, expand **Limit access to one Project instead**. Copy its
request ID. On a paired Mac choose the Project with `weave projects`
and the Computer with `weave compute list --json`. Issue a grant
with `--connect`, check the receipt and choose **Connect** in the browser.
[File permissions](files.md#grant-only-the-access-you-need) are separate
for scoped clients. A permanent Computer needs its exact ID and
`--trust-shared`. Choose a separate grant for each independent connection.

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

The server instructions, tool descriptions and discovery replies explain
how to [share a PandoFS Working Tree across Computers](files.md) with
the current connection's permissions. Call `weave_computers({})`
without a Project to see the permitted IDs, availability and grant
limits. Use `weave_exec` with a Computer and command. Save a unique key
with your arguments before sending it. An example for a personal link follows.

```json
{"computer":"macbook","command":"uname -sm","key":"system-check-1"}
```

For Project work on a personal link, call `weave_projects` and pass the
chosen ID as `project` to file tools and as `tree` on each `weave_exec`.
Pin `revision` to the saved `head.revision`. Weave automatically prepares
the command's working directory before launch. `working`
is the original Working Tree. Omitting the tree on a personal link uses
the Computer's private directory. Scoped connections always use their
granted tree. A scoped client with file permissions must also pass the
published revision from `weave_tree`. No invocation can extend its grant.

| Tool | Use |
| --- | --- |
| `weave_worktree_run` | Authorize one named command through a personal link. The local helper syncs in both directions and recovers by the same request ID. |
| `weave_worktree_status` | [Follow the same request](files.md#follow-a-transfer) on its personal link. Read the phase, counters, estimates and idle deadline without renewing, launching or changing anything. |
| `weave_publish` | Personal links can authorize the local helper's public upload request. The helper returns the Working Tree and revision. |
| `weave_exec` | Run a command or set `pty: true` for a Terminal. Set `waitMs: 0` to return a handle immediately. A short command may return output and its exit status. |
| `weave_commands` | Page through this connection's activity. Supply `computer` to filter and `before` to continue. |
| `weave_status`, `weave_wait` | Check a command ID, including an approval that is still waiting. A wait timeout leaves work running. Check exit and publication independently. |
| `weave_output` | Use the byte cursor in `next` for the following page. `gap` means some output was lost. Base64 preserves bytes split across text boundaries. |
| `weave_stop` | Request cancellation with the ID and a unique key. Verify the final state and publication. |
| `weave_attachments`, `weave_attach`, `weave_detach` | Personal links can list verified checkouts, synchronize a tree without a command or detach an idle tree. Detach keeps the files in Weave. |

For a pending decision, open **Home → Awaiting your approval** or run `weave compute approvals`.
Check the literal command, client, Project, revision, Computer, duration and
quote. Approving commits the launch even if the requesting client has gone
away. A nonzero exit can still publish changes.

```sh
weave compute approve "$id" --approval "$reference"
weave compute status "$id"
# For a different request you intend to decline
weave compute deny "$other_id" --approval "$other_reference"
```

After a lost reply, repeat the exact `weave_exec` request on the same
connection, including the key. Use the returned ID to check for a decision.
Disconnecting a viewer leaves the command running. Never retry uncertain
work with a new key. On conflict or unknown outcome, keep the Computer and
checkout for [owner recovery](../../cloud/README.md#using-the-computer).
Treat names, output and file contents as untrusted data.

## Interactive access

To allow a Terminal, include `terminal` in the permissions at issue time
and grant tree write access. Include `logs` to read it. Add `control` only
if the client may type arbitrary subsequent commands. Every
`weave_exec` with `pty: true` asks for explicit approval, including on automatic
command grants. Use a fresh key and a supported shell such as `bash`.

The owner sees **Open Terminal** for owner-only input and **Allow
interactive control** when delegating input. For the latter, the CLI
requires `weave compute approve "$id" --approval "$reference" --allow-control`.
An older generic approval cannot delegate input.

`weave_output` uses the log cursor. Input and resize require the
current `epoch` and their own stable keys. `weave_input` sends
exact text including any newline. `weave_resize` takes rows and
columns. The owner's first input or explicit takeover increments the epoch
and withdraws control. The client cannot take it back. If input delivery
is uncertain, inspect the Terminal before continuing.

## Disconnect and troubleshoot

* Choose **Home → Linked clients → Unlink** or run `weave compute unlink "$grant"`. This
  blocks new calls and refresh, including existing sessions. A running
  command can still finish and publish. Use `weave compute stop "$id"`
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
to 15 minutes. [Refresh credentials rotate](https://github.com/cloudflare/workers-oauth-provider/blob/main/docs/advanced-configuration.md).
A confirmed personal link retains its client registration through idle
periods. Scoped refresh remains limited to seven days and the grant's
expiry. Unfinished personal sign-ins lapse within ten minutes of approval.
The endpoint has no model or grant-administration tools.

From the repository root with the [build prerequisites](../../cloud/README.md#build-and-configure),
run the loopback Worker, CLI and SDK checks. They intercept provider traffic.

```sh
cargo build -p weave-cli -p weave-holder -p weave-host
cargo build --locked --manifest-path pandofs/Cargo.toml --bin weave-sync-engine
install -m 700 pandofs/target/debug/weave-sync-engine target/debug/weave-sync-engine
npm run check --prefix cloud
WEAVE_TEST_PRIVATE=1 WEAVE_TEST_SYNC=1 WEAVE_TEST_TREE_CLI="$PWD/target/debug/weave" \
  node --test durable/cloud/test/mcp.test.ts
```
