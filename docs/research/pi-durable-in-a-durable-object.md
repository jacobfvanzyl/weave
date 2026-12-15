# Can a Durable Object resume Pi's agent loop?

Local experiment, 2026-12-15, WVE-292. **Yes, with a simulated model.**
Pi Durable 1.10.0 reopened a parked tool call, waited for a person and ran a
queued follow-up across four separate local Workers runtimes. A second test
kept a collector WebSocket open across object eviction. The shipped
[local ACP adapter](../../durable/README.md) still runs on its owning Host.

## Reproduce

From the repository root, with Node and npm, run

```sh
npm ci --prefix durable --ignore-scripts
npm run test:worker --prefix durable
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
- The test collector connected to the object stub with a token generated
  for that test run. The socket survived hibernation, could fetch the
  same operation again and could deliver its receipt. It could neither
  see pending questions nor answer one. A wrong Host or key was rejected.
  Of two competing answers, only one reached the model. Cancelling a wait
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

## Limits and next decision

All prompts, results and answers are synthetic and stay on the test machine.
The model is Pi's faux provider. No code runs on a remote Host. The probe
has no public Worker entry point, model credential or webhook route.
Its test token exercises access separation only. A production bridge still
needs Dispatcher authentication, authorization and key rotation.

The probe reads Pi entries and uses Pi's queue. Clients use Weave journal
positions and the Host's queue today. The next test should attach a real
client through a local Dispatcher, disconnect it during an operation and
recover by Weave journal position. Keep one authority for each Thread
and keep questions on the client path. Decide how to preserve Weave's
journal, permissions and turn IDs independently of Pi's storage format
before moving any real history.

The simulated interruption precedes the first token. Before rollout, test
an interrupted live stream and failures of the real Dispatcher and Hosts.
Verify cloud retention and measure idle and active costs on isolated resources.
