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

Each mutation accepts `--key`. Friendly commands generate one by default.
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
no extra tools to Pi. The legacy Host Bot commands and tools are available
only without a native directory.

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
scoped to the parent's ID and generation. Children start without an inherited
home or tree grant. They cannot delegate further. Agents cannot move or close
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
and `BRIDGE_SECRET` are separate random 32-byte base64url values without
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
connect to live Host Sessions. The plural `weave threads`, Host agent
Blocks and `weave host-run` still use the legacy Host protocol during migration.
