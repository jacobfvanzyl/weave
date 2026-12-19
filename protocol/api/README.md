# Weave operations (WVE-310)

The [TypeScript catalog](operations.ts) defines method names, arguments,
result types and access. Use `Args<M>` and `Output<M>` in TypeScript, or
`Call` for a discriminated union. Run `npm run generate --prefix durable`
to refresh [offline discovery](catalog.json) and the [Rust decoder](../../cli/src/commands/api/call.rs).
Typecheck checks both files for drift. Weave calls use existing authenticated
Dispatcher requests and [Thread v2](../../docs/specs/wve-309-thread-v2.md) frames.

## People and scripts

```sh
weave                                    # Dispatcher status
weave whoami                             # authenticated device, if paired
weave api list --json                    # offline client capabilities
weave api describe thread.prompt
weave thread ls                          # IDs visible to this Dispatcher
id=$(weave thread ls | jq -er '.threadIds[0]')
weave thread inspect "$id"
weave thread prompt "$id" --key review-1 "Review the changes"
weave thread events "$id" --follow
```

To make the same submission through the generic interface, pass a JSON object
with `--args`, read a file with `--args @request.json`, or pipe it in.

```sh
jq -n --arg id "$id" '{threadId:$id,key:"review-1",text:"Review the changes"}' |
  weave api call thread.prompt --args -
```

A receipt confirms admission. Inspect `state.active`, `state.queued` and
`state.pending` for progress. An approval's `request.summary` names the
original target, even if the Thread moved. Check it before deciding.
Use the returned turn ID and request ID. A question needs text.

```sh
weave thread decide "$id" "$turn" "$request" deny
weave thread answer "$id" "$turn" "$request" "Use the existing tests."
weave thread steer "$id" "$turn" "Focus on the parser."
weave thread cancel "$id" "$turn"
```

Thread mutations accept `--key`. Friendly commands generate one by default.
For automation, save a unique key and the inspected `state.head.generation`
before submission. Pass the generation with `--generation` or the JSON
`generation` field. On an uncertain result, retry only the identical command
with both values. A changed generation requires fresh inspection. The CLI
never automatically resubmits.

Events are JSON lines. Each `entry` has a cursor and a public item. Each
`state` replaces the live view, including when the head is unchanged. Save
the cursor or head after processing it. Resume with `weave thread events "$id"
--after "$cursor" --follow` where `cursor` is that JSON object. A stale cursor
requires a full replay. Stopping the CLI disconnects a view and leaves work running.

## Cloud Projects

The owner's `project.list` returns stable IDs, display names and Thread
bindings. Use `project.create` with a unique retry key to get a dedicated
Working Tree. `project.thread` takes that ID in `project`, a retry key and
an optional Template. File operations and `process.resources` and
`process.plan` accept the same optional ID. Omission selects the original
Working Tree. Process approval identifies a saved proposal and cannot
change its Project. Pi can only work with the tree assigned to its Thread.

### Project Git operations

`git.status` takes a Project ID. Pin the returned Working Tree revision
and current commit for `git.diff`. Request a review with `git.github`,
`git.branch`, `git.switch`, `git.commit`, `git.pull` or `git.push`.
Read remaining paths with `git.review` and its next offset. Only the
paired person can `git.apply` an exact approval. A push approval can send
file contents to GitHub. While the result is `progress`, repeat the same
request. The terminal receipt is replayable. An unfinished operation
remains visible in `git.status`. Use `git.abandon` to discard unpublished
preparation. These operations are absent from child and agent discovery.
For credentials and examples see the [owner guide](../../cloud/README.md#github-import-and-git).

## Resource selection

On a paired directory with `resourceChoicesV1`, the app's **Thread resources**
and **New Process** use the same owner operations as the CLI. Pi cannot
enumerate your grants or retarget its own work. Each offer is a complete
combination, including the relative directory and Environment version.
Choose a listed ID verbatim. A null profile means files only. A null
Computer with a profile means automatic placement.

```bash
menu=$(weave thread resources "$id")
printf '%s\n' "$menu" | jq '{source, selected, inherited, options}'
# Select a files-only offer for the tree you reviewed.
choice=$(jq -er --arg tree "$tree" 'first(.options[] | select(.tree == $tree and .profile == null) | .id)' <<<"$menu")
weave thread use-resources "$id" "$choice" --expected "$(jq -er .revision <<<"$menu")"

# Read again before returning to the current home or personal defaults.
menu=$(weave thread resources "$id")
weave thread use-resources "$id" inherit --expected "$(jq -er .revision <<<"$menu")"

# For an independent Process, copy choice from this separate inventory.
launch=$(weave process resources --json)
printf '%s\n' "$launch" | jq .options
weave process start 'make test' --choice "$choice_from_launch" \
  --expected "$(jq -er .revision <<<"$launch")" --plan --json
```

`thread.resources`, `thread.useResources` and `process.resources` are
discoverable through `weave api`. The generic Process result wraps the menu
in `choices`. Use either `tree` or the pair `choice` and `expected` in
`process.plan`. A menu revision protects the selection and eligible offers.
The launch approval separately fixes the content revision and the quote.
Review a stale menu again before submitting a new key. Recover an uncertain
receipt using the same key and identical input. A pinned Computer can wait
offline. A missing grant never redirects a pin to the default.

## Processes

With a [Process controller](../../durable/processes/README.md) connected to
the directory, use the same ID from another device. A home Session is optional.

```sh
weave process                                     # list recent and older work
weave process start 'make test'                    # review, run and follow
weave process start 'make watch' --background      # review and return an ID
weave process terminal --shell sh --name Build     # persistent interactive shell
weave process inspect "$process_id"
weave process logs "$process_id" --follow
weave process attach "$process_id"                 # Ctrl-] detaches
weave process handoff "$process_id" "$thread_id"
weave process handoff "$process_id" --take
printf 'pwd\n' | weave process input "$process_id"
weave process background "$command_id"             # let a Pi command outlive its turn
weave process extend "$process_id" --hours 1 --key longer-1
weave process extend "$process_id" --keep-alive false
weave process stop "$process_id"
```

Fresh commands follow through exit and publication. The first input takes
control. Reading or closing a view leaves the Process alone. Noninteractive
attach follows output. Use `--json` to read typed receipts and pages.
In the app, choose **Processes** in the sidebar or **Open a Process…** in
a Session's command palette or new Block menu. A Thread's tool entry
can open the same view.

For scripts, preview the exact command and placement, then accept that
plan only. Keep the request key and ID across a lost reply.

```sh
weave process start 'make test' --key test-1 --plan --json > plan.json
jq -r .summary plan.json
# After approval, accept only this ID and approval reference.
jq '{id,approval}' plan.json | weave api call process.start --args -
weave process attach "$(jq -r .id plan.json)"
```

The equivalent friendly command repeats the identical launch with the
same `--key` and `--approve`. `process.logs` accepts a byte cursor and
optional `screen` request. Decode each chunk's base64 `data`, handle a
`gap`, and resume at `next`. `process.list` pages with `before`. For
input and resizing, supply the current control `epoch` and a unique key.
Inspect output after an uncertain delivery. Never replay it with a new key.
See `weave api describe process.input` and `weave api list --json`.

## External Compute access

Use `weave compute grants` from a paired CLI to issue a credential, inspect
shared usage, narrow the scope or revoke it. Open **Processes** on a paired
device or use `weave compute approvals` to review an exact proposal. A
decision requires its Process ID and matching reference. Review the
[setup, permission and billing guide](../../durable/processes/grants/README.md)
before issuing access. Every session on a connection shares the same grant.
Use [hosted MCP](../../durable/mcp/README.md) to connect an external client.
Only a decision with `allowControl: true` delegates Terminal input.

`compute.issue`, `compute.connect`, `compute.grants`, `compute.grant`, `compute.narrow`,
`compute.revoke`, `compute.approvals` and `compute.decide` require the paired
owner. The first accepts only a verifier. The second links a pending OAuth
request ID to a fresh grant. Keep raw credentials off the
command line. No external client or Pi tool can invoke these methods.

## Create, move and close

On a Dispatcher with a native directory, create a Thread without a home
Session or a compute instance. Reusing the creation key returns the same ID,
even after closing the Thread. Use a new key for each new Thread.

```sh
id=$(weave thread create --key review-42 | jq -er .threadId)
weave thread set-home "$id" "$session"
weave thread inspect "$id" | jq '{home:.state.home,lastAssistant}'
weave thread detach-home "$id"
weave thread close "$id"
weave thread events "$id"
```

Set the home again to move. The owner must recognize the Session. Moves
and detachment affect future selection. Pending approvals keep their original
target. Only explicit closure seals the Thread and cancels remaining work.
History stays readable. Closing a parent leaves its children independent.
The equivalent API operations are `thread.create`, `thread.setHome`,
`thread.detachHome` and `thread.close`.

## Headless runs and Bots

`weave run` calls `thread.run`. With no `--resume`, the directory reserves a
Thread using the supplied or generated key. Reservation keys for runs,
named Threads and ordinary creates have separate scopes. A repeated run
with the same key goes to the same Thread. Pi checks the prompt against the
original admission and returns the same receipt or a key conflict. Use
`--resume ID --generation GENERATION --key KEY` to pin a retry. A new turn
always needs a new key.

`weave bots add`, `list`, `show` and `send` use `bot.create`, `bot.list`,
`bot.show` and `bot.send`. Names are case-insensitive ASCII identifiers,
up to 48 characters, starting with a letter. Use letters, digits, hyphens
and underscores. The `wt-` prefix is reserved. Creation binds a name and
optional instructions permanently to one Thread ID. Keep secrets out of
instructions. The app opens that same Thread. Set its optional home,
inspect, cancel, answer and close it with the ordinary Thread commands.
Closing seals the Thread and retains the name and history. No rotation or
background polling is required. Model and reasoning come from the runtime
grant. The local test Worker has only a synthetic model.

Use `weave bots promote THREAD_ID Scout --instructions "Review open work"`
to name an existing open personal Thread. This is the owner's
`bot.promote` operation. It returns the same Thread ID, name and retry key.
The name stays reserved. A retry after a lost reply must use the same
`--key`, name, instructions and Thread ID. The current turn and pending
approval keep their original context. New turns, including queued
follow-ups, receive the instructions. Naming starts no work. Add schedules
separately with `weave schedules add --bot Scout`.

Runs and sends accept stdin, `--json`, `--detach`, `--timeout 30s` and
`--key`. A detached run prints the Thread ID, or a receipt with `--json`.
Otherwise the CLI prints just the selected turn's assistant text. JSON
returns one receipt with `text` and `outcome`. For the event stream use
`weave thread events ID --follow`. Exit 0 means completed or detached,
4 failed or interrupted, 5 cancelled, 7 waiting on a person (possibly on
an earlier turn in the queue), and 8 timed out. Waiting and timeout leave
work intact. Inspect the Thread for the actual request and its target.
Retry the original submission to retrieve its result after answering.

## Schedules and webhooks

On a Dispatcher with a native directory, `--bot` resolves a name once at
setup. The Dispatcher saves the Thread ID. Use `--thread` directly for
unnamed Threads or static native grants. The app's calendar lists both
kinds of schedule on that Thread. For one prompt at a specific time use
`--at` with an ISO timestamp in place of `--cron`.

```sh
id=$(weave bots show Scout | jq -r .threadId)
weave schedules add review --thread "$id" --cron '@daily' -- "Review recent changes"
weave schedules run review
weave schedules occurrences review --json
```

For Standard Webhooks, unlock the Dispatcher vault and configure the
connection locally. Use a private file containing the signing secret.

```sh
weave connections add build --standard
weave rules add alert --connection build --event build.done --bot Scout \
  --prompt "Review build" --secret-file "$HOME/.config/weave/build.key"
weave rules history --json
```

The rule chooses the destination. Verified event content is labelled as
untrusted input. Signing secrets stay outside the Thread. Webhook delivery
means Pi accepted the prompt. For schedules the Dispatcher also follows
the turn to its outcome. Reconnecting uses the original command key and
journal cursor. An overlapping run of the same schedule is skipped. Other
prompts can queue during an approval. Removing a schedule stops future
submissions and leaves accepted work alone. Closing the Thread ends the
Bot and subsequent occurrences fail.

Dispatcher clients use `nativeTriggersV1` and the existing schedule and
rule requests. These controls are for authenticated clients. They grant
no extra tools to Pi.

## Delegating from Pi

Use `weave_api` with `{"method":"api.list"}` for the calling Thread's
catalog. `whoami` and `thread.list` need no working tree or shell. The
runtime determines the caller. Arguments cannot select a role, parent,
route or credential.

With a directory, a top-level Thread can create a direct child, inspect it,
submit a prompt and cancel one of its turns. Each write needs a separate
human approval on the parent. For example, send
`{"method":"thread.create","args":{"key":"review-42"}}`. Inspect the returned
ID with `thread.inspect`. Pass its `state.head.generation` along with
`threadId`, `key` and `text` to `thread.prompt`. A receipt means the prompt
was admitted. Inspect again for progress and `lastAssistant`. Supply
`turnId` in place of `text` for `thread.cancel`.

The parent's list contains itself and its own children. Creation keys are
scoped to the parent's ID and generation. Children inherit neither a home
nor a resource pin. An authority can grant its own defaults to a child.
Personal Threads on the development pilot share the same synthetic sample
by default. Children cannot delegate further. Agents cannot move or close
Threads, answer questions or decide approvals. A child's requests still go to
the person. As with any prompt, keep credentials out of proposed work.

## Scope and configuration

Discovery in the CLI describes the installed client. The Dispatcher resolves
the owner and the authority admits each command. Local callers use the
Dispatcher's Unix socket. Remote callers use their paired device key.

Keep `durable.json` private (0600) in the Dispatcher directory. A static v2
grant contains `runtimeVersion` 2, a `threadId`, a WebSocket `origin` and a
unique `clientSecret` shared with the Worker. Static grants, singly or in an
array, target pre-provisioned Threads and cannot create or manage them.
Only loopback can use cleartext. Native grants never start a Host collector.

For the opt-in directory, supply **one object** with the same fields and
`"directory":true`. Its `threadId` names the directory itself. Give it a
fresh client secret for the whole namespace. Never reuse a static key.
The [local Worker harness](../../durable/worker/runtime.ts) binds
`DIRECTORIES` to SQLite-backed `ThreadDirectory`, `THREADS` to `NativeThread`,
and sets `DIRECTORY_ID` and `THREAD_ID` to the directory ID. `CLIENT_SECRET`
is a random 32-byte base64url value without
padding. Do not set `PLACEMENTS`. Keep secrets out of the repository.

The directory keeps reservations, names, instructions and parent relationships. Each
Thread still has one Pi journal. The current inventory fits in a single
response and is limited to 4,096 IDs, including closed Threads.

The [local Worker test](../../durable/worker/native-restart.ts) provisions an
isolated Dispatcher and deterministic model. From the repository root run

```sh
cargo build -p weave-cli
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```

The Worker uses fixture Sessions `a` and `b`, files and compute. It does not
connect to live Host Sessions.
