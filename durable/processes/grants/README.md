# External Compute grants (WVE-357)

A grant belongs to **one authenticated connection**. Every T3 session using
that connection can see the same permitted Processes, reuse the same
request keys and spend the same allowance. Reconnecting keeps the binding.
A session title, conversation ID or tool argument cannot subdivide it.
Issue another grant with a fresh credential for an independent client.
Different grants isolate control and accounting. They do not isolate
files or programs on a shared operating system.

The paired app and CLI are the owner. Pi and external clients cannot manage
grants or decide requests. External commands use the existing Process
service without creating a Weave Thread or generating a model turn.

## Personal links

With `personalLinksV1`, a paired owner can [link a client](../../mcp/README.md)
across all current and future Projects and Computers until unlinked. This
is a separate choice on a fresh sign-in. The MCP client cannot set this
mode in a policy, change targets by mutating a session default or manage
other connections. A personal link shares the existing provider limits
and grants no extra budget for per-run charges. Explicit terminal
control always needs review. Unlink before replacing a personal link with
a scoped grant. The following instructions describe scoped grants.

## Owner workflow

The cloud Dispatcher advertises `computeGrantsV1` on its paired directory.
For T3 or another [hosted MCP client](../../mcp/README.md), use
`--connect` with the request ID on the browser consent page. A paired
owner links one grant to the pending exchange. Never send a connection
file to the public endpoint. The following credential-file example is for
a private service embedding. Grant issue leaves Computers asleep.

Use a paired CLI with a supporting Dispatcher. Find a Project ID with
`weave projects` or use `working` for the original Working Tree. Find
Computer IDs in `weave process resources --json`. Choose a new file in a
private directory outside any Project, sync root, shell or model context.

```sh
weave compute grants issue "Build review" --project "$project" \
  --computer "$computer" --credential-out "$private_dir/build.key" \
  --permission inspect,run,logs,stop --tree-access write \
  --expires-in 3600 --max-concurrent 1 --max-runs 3 --max-seconds 300
weave compute grants list --json
weave compute grants show "$grant"
```

This example admits zero-priced, isolated placements. For a **trusted**
client on a reusable Fly Sprite, choose `--computer fly-sprite` and include
both `--allow-metered` and `--trust-shared` when issuing the grant. Review
the [Computer's billing and disk boundaries](../../../cloud/README.md#run-a-command-or-terminal)
first. A shared shell can reach other Project directories, installed tools,
processes and local credentials accessible to its OS user. Project scoping
controls Weave routing and publication. Use an isolated machine for
untrusted code. Never place a Weave pairing, connection key or provider
token in a checkout.

The CLI creates a new mode-0600 file and flushes it before sending the
SHA-256 verifier of a random 32-byte credential. It refuses existing paths,
including symlinks. Keep the single line private. The trailing newline
belongs to the file. Never paste the credential into a prompt, argument,
URL, script or log. The owner never gets a copy back from the service.
If the response is lost, retain the file and inspect the grant list before
issuing another. An exact `compute.issue` retry with the original verifier
and policy recovers the same record, including a revoked one.

Open **Processes** on a paired device and choose **Review**. The UI shows
the requesting connection, literal command, duration, background mode,
Project, directory, revision, Computer, Environment, profile and billing.
Use **Approve once** or **Deny**. From another paired CLI you can instead
inspect and answer the same proposal.

```sh
weave compute approvals
weave compute approve "$process" --approval "$reference"
# To decline a different pending request
weave compute deny "$other_process" --approval "$other_reference"
weave process inspect "$process"
```

Approval commits the start intent immediately, even if the client has
disconnected. A decision receipt confirms the decision. Use the Process
ID for exit status and publication. When a reply is lost, repeat the
same decision or inspect the Process. A rejected or expired plan cannot
run. After a revision change, deny the old plan and request a new plan
with a new key. Never retry an unknown launch with a fresh key.

```sh
weave compute grants narrow "$grant" --if-version "$version" \
  --permission inspect,logs --tree-access none --require-approval
weave compute grants revoke "$grant"
```

Narrowing replaces the supplied lists with subsets and keeps other
fields. Use `--no-metered` or `--no-shared` to withdraw those opt-ins.
`--expires-in` on a change must move the absolute expiry earlier. A real
change invalidates outstanding reviews and prevents queued commands
under the old version from launching. Revocation is permanent. Expiry
and revocation cut off reads and controls too. Running commands may still
finish, incur their already authorized charges and publish. Use the
paired owner's `weave process stop` separately when a stop is wanted.
The internal monitor retains responsibility for cleanup and recovery.

## Permissions and limits

| Policy | Effect |
| --- | --- |
| Project, tree and Computers | One existing Project and its Working Tree. Choose specific Computer IDs. A files-only grant can omit Computers. The client sees only matching installations. |
| `inspect` | Discover choices, list this connection's work and inspect its status. This is the only default permission. |
| `logs`, `stop` | Independently permit cursor-based output or a stop request for a Process belonging to the connection. |
| `run` | Propose and submit a shell command. Requires `--tree-access write` because a shell can change files. |
| `background` | Additionally allow a background run. |
| `terminal` | Propose a persistent Terminal. Requires write access and explicit owner approval even with automatic commands. |
| `control` | Request input and resize on a Terminal. Requires `terminal` and an explicit **Allow interactive control** decision or `--allow-control`. Owner input withdraws control. |
| `readFiles` | Discover the [MCP file tools](../../mcp/files.md), list, read and search the granted tree and resolve earlier revisions. Requires read or write access. |
| `editFiles` | Create, overwrite, rename and remove files directly without per-save approval. Requires write access. Exact text edits also need `readFiles`. |
| `--tree-access` | Defaults to `none`. A read-only tree cannot run a shell. Write access alone grants no direct file tools. |
| `--automatic` | Allow commands inside the same constraints to run without an owner decision. Omit for independent approval on each command. |
| `--expires-in` | Defaults to one hour from issue. The service checks expiry on requests and before dispatch. |
| `--max-concurrent` | Defaults to one. Includes queued work, publication and unknown outcomes retained for recovery. |
| `--max-seconds` | Per-command runtime, default 300, maximum 3600. A shorter provider limit wins. No requested warm period or extensions. |
| `--max-runs` | Defaults to one lifetime admission, shared by all users of this connection. |
| `--budget-micros` | Cumulative reservation limit in millionths of the account currency. Defaults to zero. |
| `--allow-metered` | Opt in to provider metering. A reusable Sprite reserves zero per command and can still incur charges under the shared provider limit. |
| `--trust-shared` | Explicitly accept the shared machine boundary for permanent Computers, reusable Sprites and shared execution. |

A successful admission reserves one run and the quoted amount once.
A retry cannot reset usage. There are no automatic refunds, even for a
failed or subsequently withdrawn launch. The pool checks its own spending
limit separately at dispatch. The reservation ledger cannot bound an
external invoice. Metering can lag and cold storage is extra.

## Service contract and verification

1. The Dispatcher resolves an OAuth connection or verifies the credential
   of a private service client.
   Inside the private Compute binding, a unique lookup derives the grant
   ID. Keep the credential out of Compute and the subject out of arguments.
2. The bound client can request `resources`, `plan`, `start`, `list`,
   `inspect`, `logs`, `stop` and approved Terminal `input` and `resize`.
   Send a fresh launch key for new work.
   The plan reference binds the original caller, arguments, provider,
   version, target, runtime and quote. It carries no approval authority.
3. On `start`, return `waiting` for independent review, `denied` for a
   rejected proposal, or a Process status after admission. Retrying the
   identical start is safe. Recheck the current tree before admission and
   again before execution. Concurrent decisions serialize through the
   Process lock and one SQLite transaction for approval, counters and
   start intent. Denial, revocation and listing can proceed offline.
4. On reconnect, revalidate the credential and use the existing IDs and
   log cursor. Recovery follows the original provider receipts. Keep the
   machine and publication state on conflict or uncertainty.

Run from the repository root with the pinned dependencies and Node installed.
The Worker test builds the production bundle and intercepts upstream calls.
Each paired CLI fixture gets a new temporary state directory.

```sh
node --test durable/test/compute-grants.test.ts durable/test/compute-boundary.test.ts
cargo build -p weave-cli
npm run check --prefix cloud
WEAVE_TEST_PRIVATE=1 WEAVE_TEST_TREE_CLI="$PWD/target/debug/weave" \
  node --test --test-name-pattern="external Compute grants" durable/cloud/test/fly.test.ts
```

To run the same path through the rendered iPad layout, use the local
bundles from above and Playwright WebKit. The test pairs its own devices,
issues a grant, denies a command, then approves a different request and
checks the published revision, exit code and admission count from the CLI.

```sh
(
  cd app && bun run build &&
  WEAVE_TEST_PRIVATE=1 WEAVE_TEST_TREE_CLI="$PWD/../target/debug/weave" \
    node --test --test-name-pattern="CLI-granted" scripts/cloud-check.ts
)
```
