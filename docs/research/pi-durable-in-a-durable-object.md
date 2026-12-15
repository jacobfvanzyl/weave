# Can a Durable Object resume Pi's agent loop?

Local experiment, 2026-12-15, WVE-292. **Yes, with a simulated model.**
Pi Durable 1.10.0 reopened a parked tool call, waited for a person and ran a
queued follow-up across four separate local Workers runtimes. A second test
kept a collector WebSocket open across object eviction. A real Dispatcher
then recovered a lost operation reply from a joined Host. The shipped
[local ACP adapter](../../durable/README.md) still runs on its owning Host.

## Reproduce

From the repository root, with Node, npm and the Rust toolchain, run

```sh
npm ci --prefix durable --ignore-scripts
npm run test:worker --prefix durable
cargo test --test durable -- --ignored --nocapture
```

The lockfile pins the test runtime. We used Node 26.12.1, workerd 1.20261208.1
and compatibility date 2026-10-23. No account or deployment is needed.

[The probe](../../durable/worker/probe.mjs) opens one object by name for
each synthetic Thread. Pi owns the tables with the `pi_` prefix. Weave's
test table holds the operation or question by Pi task ID. Both use the
same asynchronous SQLite adapter. The [shared tool definitions](../../durable/waits.mjs)
write the intent before parking. A collector can only see operations whose
tasks have committed the sleep. A repeated pull can return the same operation.
The target still needs its durable receipt for the original Host and key.

Pi's [wake callback](https://github.com/earendil-works/pi/blob/v1.10.0/packages/durable/README.md#sleeping-and-waking-up)
reports runnable work and the earliest deadline. The probe arms a recovery
[alarm](https://developers.cloudflare.com/durable-objects/api/alarms/) before
starting work. An early wake checks the clock again. A task waiting only
for an external signal leaves no alarm scheduled.

## What survived

- [Workers tests](../../durable/worker/probe.test.mjs) use Cloudflare's
  [eviction and alarm helpers](https://developers.cloudflare.com/durable-objects/examples/testing-with-durable-objects/).
  Reopening a Thread and repeating its turn ID recovered the original
  submission. Another Thread could use the same turn ID independently.
  A deadline survived eviction and an early alarm. Advancing the harness
  clock and invoking the alarm delivered one result.
- Eviction during a simulated provider call left a recovery alarm. The
  new instance observed the retry delay, then made one new attempt. Repeating
  the submission after completion made no further model request.
- The test collector and the object proved knowledge of a fresh shared
  secret for one Thread. A replayed proof failed. The socket survived
  hibernation and delivered the receipt after pulling the same operation
  again. It could neither see pending questions nor answer one. A wrong
  Host, operation name or key was rejected. Of two competing answers,
  only one reached the model. Cancelling a wait
  prevented a late result from continuing the turn. An unknown outcome
  stopped the loop.
- [The restart test](../../durable/worker/restart.mjs) bundles the Worker
  without Node compatibility and starts a new Miniflare runtime against the
  same temporary storage at each step. The first runtime parks a build
  and queues a follow-up. The second receives the result and asks for
  approval. The third rejects a repeated result, accepts the answer and
  runs the follow-up. The fourth rejects a late answer. Concatenating the
  pages read by entry ID yields exactly the committed history, with one
  operation and one approval.

## Connecting the Dispatcher

The [integration test](../../dispatcher/tests/durable.rs) runs a real Dispatcher
and Host in isolated directories with a local workerd process. The Dispatcher
opened an outbound WebSocket before any work was pending. The object parked
a build, then the Dispatcher started it over the Host's joined connection.
A relay dropped the Host's reply. After the command wrote a line to a file,
the test stopped the Dispatcher, repeated the submission and queued a second
turn. On restart the Dispatcher recovered the same key's output. A private
answer to the object's question released the queued turn. The test also
cancelled a different request while its Host was offline and checked the
first key again. The file contained exactly one line.

The same bridge also worked with separate Linux processes running
`weave daemon run`, `weave dispatcher run` and the local Worker. The
Dispatcher connected to the object first, then retried until its joined
Host was online. After the build returned, we stopped the Dispatcher and
answered the pending question through the runner. The object completed
the turn while the Dispatcher was down.

## Carried clients (2026-12-15)

The [client experiment](../../dispatcher/tests/durable.rs) uses the existing
Rust Host client. It attached by Weave Thread ID, observed an operation on a
joined Host, and detached with an unanswered question and another prompt
queued. We stopped the Dispatcher and replaced the local Workers runtime.
The object recovered from its SQLite directory. Reattachment from a saved
journal position returned only the unseen events and the same pending request.
The client answered once, received the reply and saw the queued turn complete.
The target file held one line. Separate Worker tests retained attached views
over eviction and accepted one of two simultaneous answers.

[The object](../../durable/worker/thread.mjs) owns the Weave journal and
admission queue for this path. It associates Weave turn IDs with Pi
submission IDs. The authenticated collector still sees only operations.
A separate [client grant](../specs/wve-175-dispatcher.md#carried-access-to-the-durable-object-wve-292-experimental)
carries the person's Host protocol connections through the Dispatcher.

## Limits and next decision

Prompts, results and answers are synthetic. Only the isolated Host runs
a configured command. The model is Pi's faux provider. Both routes run on
loopback. There is no deployment, public ingress or model credential.
[Placement](../../durable/README.md#creating-and-finding-durable-threads)
now lets the app and CLI create and discover multiple Threads. Each grant
covers one Thread and one compute Host. Production key provisioning,
rotation and moving existing history remain open.

The simulated interruption precedes the first token. Before rollout, test
an interrupted live stream and a target machine failure during execution.
Verify cloud retention and measure idle and active costs on isolated resources.
