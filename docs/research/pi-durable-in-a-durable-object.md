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

## Isolated Cloudflare run (2026-12-15)

We ran revision `5b6cb40a` with one temporary Worker on workers.dev,
one SQLite namespace and one fresh Thread grant. The public webhook
Worker and the installed Weave services were separate. The Dispatcher
and Host were local processes with temporary state. Only the Dispatcher
opened connections to the Worker, over WSS.

To repeat the test, bundle [the probe](../../durable/worker/probe.mjs)
with the same esbuild options as [the local runtime](../../durable/worker/runtime.mjs).
Use a fresh Worker name, compatibility date 2026-10-23, SQLite class
`ThreadProbe`, and a `THREADS` binding to that class. Provision just one
entry in the `PLACEMENTS` secret as in [the fixture](../../durable/worker/local.mjs),
with independent collector and client keys. Use the matching private
`durable.json` with the Worker's WSS origin. Disable preview URLs and
invocation logs. Never supply real prompts, repository access or a
model credential. The Worker receives the synthetic messages, operation
receipt and answer. Only the fixture Host runs a command.

The CLI created a Thread twice with the same key and got the same ID.
Eight sequential prompts each returned the expected echo. The ninth
prompt requested a build while the Host was disconnected. The Dispatcher
retried three times. Once the Host rejoined, the command appended a
single line to a temporary file and returned `done`. The Thread then
waited for approval with no client attached. A read-only export during
that wait contained 44 SQLite pages of 4 KiB each.

We left the collector connected throughout 10:32–10:35 UTC. After a
Dispatcher restart a newly paired app client (HostStore in Node) recovered
the question, supplied a synthetic answer and saw the turn finish. The
file still had one line. This exercised the approval protocol, with no
real release or paid model call.

The first client after a later idle period sometimes received HTTP 500
(1101). Pi woke while reopening its root, before the collector could
read the restored client journal. We reproduced the failure in a
[forced eviction test](../../durable/worker/probe.test.mjs). The
[probe](../../durable/worker/probe.mjs) now handles these early wakes
in the existing recovery pass. We
redeployed the probe to the same temporary namespace and kept its history.

### What ten more turns cost

At 10:44 UTC we sent ten short, sequential echo prompts via
`weave threads prompt --durable --wait`. Each used a new client connection.
The temporary test bundle counted SQLite cursor rows, alarm sets and
WebSocket messages in memory. Two authenticated counter reads bracketed
the batch. We scoped [Cloudflare analytics](https://developers.cloudflare.com/durable-objects/observability/metrics-and-analytics/)
to the new namespace and script, grouped by UTC minute. The first
responses were incomplete. We checked the periodic counters against
the in-object measurements instead of adding successive snapshots.

| Meter | Observed in the test minute | Pro-rated USD |
| --- | --- | ---: |
| SQLite writes | 660 rows | 0.000660 |
| Alarms | 31 sets including recovery, none fired | 0.000031 |
| SQLite reads | 2,667 rows including 16 on recovery | 0.00000267 |
| Object duration | 678,160 µs active, 0.08680448 GB-s | 0.00000109 |
| Object requests | 12 fetches plus 50 inbound messages at 20:1 | 0.00000218 |
| Worker requests | 10 upgrades and 2 counter reads | 0.00000360 |
| Worker CPU | 14.63 ms of invocation CPU | 0.00000029 |

**About $0.00070 per ten turns, or $0.07 per thousand at this mix.**
This is a unit-cost estimate at [Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [Workers](https://developers.cloudflare.com/workers/platform/pricing/)
paid overage rates. The sample alone fits the free allowances. Paid
allowances and whole billing units apply across the account, so this
isn't an invoice. We counted each alarm set as one additional write.
We used the counter deltas for the ten upgrades and 50 messages because
the invocation dataset returned varying partial counts. Including the
separately reported 190 ms of Worker startup CPU at the same rate would
add about $0.000004. Storage, the Host and any model charges are separate.

The ten turns took about 28 seconds end to end. They wrote 66 rows
each, the same as in two earlier batches. Reads rose with history
(2,029, 2,347 and 2,667 in the respective minutes, including recovery
and diagnostic traffic). Longer transcripts and tool-heavy turns need
their own measurements.

### Idle and cleanup

Neither the pending approval window nor 10:45–10:47 UTC after the fix
showed Worker requests or reported object compute or writes. This is
zero observed incremental compute in five idle minutes, with limited
analytics resolution. On the first request after the second wait the
instance ID had changed, the collector was still waiting, and no alarm
was scheduled. The CLI read the last answer on its first try.

The database grew from 236 to 252 KiB during the measured batch. Holding
252 KiB for a month at $0.20 per decimal GB-month would cost about
$0.000052 beyond the included storage. A database export immediately
after the batch still showed 29 completed turns. A later export showed
39 and matched the live size. Check the journal head before relying on
an export for recovery.

Explicit close retired the Thread. We stopped both local services,
deleted the test Worker and verified the script and namespace were absent.
No durable deployment configuration or account setting changed in Weave.

## Limits and next decision

Prompts, results and answers are synthetic. Only the isolated Host runs
a configured command. The model is Pi's faux provider. The checked-in
runner uses loopback. There is no standing cloud deployment for this probe.
[Placement](../../durable/README.md#creating-and-finding-durable-threads)
now lets the app and CLI create and discover multiple Threads. Each grant
covers one Thread and one compute Host. Production key provisioning,
rotation and moving existing history remain open.

The simulated interruption precedes the first token. Before rollout, test
an interrupted live stream and a target machine failure during execution.
Verify cloud retention and repeat the measurements with a representative
workload before projecting a monthly budget.
