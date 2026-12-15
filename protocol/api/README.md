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

## Scope and deployment

Discovery describes the installed client. The Dispatcher resolves the owner and
the authority admits each command. Local callers use the Dispatcher's Unix
socket. Remote callers use their paired device key. An agent uses the Pi
`weave_api` tool directly with `method` set to `api.list`, `whoami` or
`thread.list`. Its scope is its own Thread, derived inside the authority.
It cannot supply a role, route, credential or approval decision. These reads
require no working tree, compute lease or shell.

This first client targets pre-provisioned Threads. Use a private
`durable.json` (0600) in the Dispatcher directory. Each native grant contains
`runtimeVersion` 2, a `threadId`, a WebSocket `origin` and a unique
`clientSecret` shared with the Worker. Only loopback can use cleartext.
A single grant or an array is supported. Native grants never allocate
compute or run a Host collector. Older grants without an explicit version
continue using the legacy path. Keep secrets out of the repository.

The [local Worker test](../../durable/worker/native-restart.ts) provisions an
isolated Dispatcher and deterministic model. From the repository root run

```sh
cargo build -p weave-cli
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```

Native creation, home management and explicit closure still belong to the
owner. The app, Bots, `weave run` and plural `weave threads` still use the
legacy Host protocol during migration.
