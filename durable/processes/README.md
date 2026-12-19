# Shared Processes (WVE-325)

A Process belongs to the person. Its originating Thread, an optional home
Session and any number of viewers can come and go. Use the
[public operations](../../protocol/api/README.md#processes) or the app to
find it by its `wp-` ID. The ID grants no access.

| Launch | In Pi | After the turn |
| --- | --- | --- |
| Fresh command | `weave_shell({ command })` | Pi waits for exit and publication. Cancelling the turn requests a stop. |
| Background Process | `weave_shell({ command, background: true })` | Returns a Process ID. Stdin stays open. |
| Persistent Terminal | `weave_terminal({ shell: "sh" })` | Returns a Process ID. The shell keeps its directory, environment and screen. |

The two persistent modes survive closing a view, Session or Thread. A
command moved to the background keeps its original closed stdin. A
person's own CLI or app launch has no owning turn. Closing a client
disconnects its observer. Only an explicit stop, an applicable deadline,
turn cancellation for a fresh Pi command, or the program exiting ends work.

## Embedding

[Processes](index.ts) handles authenticated requests, approval checks,
placement and recovery without starting Pi. Import the
[execution types](../../protocol/compute/service.ts) in the controller,
pool and providers. Keep tool calls, journal entries and turn cancellation
in the [native adapter](../native/process-controller.ts). The shared
[Process schema](contract.ts) validates the existing operations catalog.

Run one controller per
[ComputerPool](../../protocol/compute/README.md#placement-and-lifetime-wve-324).
It owns the Process directory and polls active work independently of the UI
and the Pi alarm. Its SQLite tables share the pool's private database.
Provider databases remain separate. Keep all three outside the Working Tree.
They can contain commands, names, output and placement information.

```ts
// For a placement that also serves Pi. Use Processes alone otherwise.
const processes = new NativeProcesses({
  pool,
  select,      // (caller, pinned selection) => authorized Working Tree and compute binding
  resources,   // optional () => { options, defaults } for the paired launch picker
  policy,      // caller => { resolve, current } for that exact grant and placement
  canHandOff,  // optional authorization for a different Thread to receive input
});
```

* Supply the authenticated Thread ID for Pi, or `person` for the device
  directory. Resolve a detached Thread from its own grants. Resolve a
  personal launch from the requested tree or personal default. Neither
  operation needs a Session. Reject incompatible requests. The
  [fixture](../test/process-fixture.ts) uses synthetic grants and files.
* Inject `processes: processTools(processes, threadId)` into the
  [Node native service factory](../native/processes.ts). In workerd,
  give the directory and Thread objects the same private `PROCESSES`
  service binding. [The local Worker](../worker/runtime.ts) adapts the
  port with [serve](../native/process-binding.ts). The service trusts the two runtime
  callers. Never expose its envelope as an unauthenticated HTTP route.
  Only a device with access to the authenticated directory may use
  person operations. There is no Host fallback or automatic provisioning.
* Grant checks, offer prices and names come from the controller. Keep the
  original grant addressable after a home move. Require a separate check
  before another Thread gets input. The controller checks access again on
  every action. A Thread cannot take control, accept its own proposal,
  choose a provider or name another caller.
* Await `processes.close()` before closing the pool, providers and
  databases. On restart reopen the same stores, placement and single
  controller. A viewer or Thread is unnecessary for recovery.
  `pollMs: 0` is for tests that drive `tick()` themselves.

### Standalone clients (WVE-356)

The [standalone fixture](../test/process-client.test.ts) authenticates a
synthetic credential and binds `processes.client(subject)` on the trusted
side. Only pass the resulting `request` port to the client. Never accept
the subject from action arguments. The fixture supplies three synchronous
checks under `clients`.

* `active(subject)` checks the binding on every request and at admission.
* `resources(subject)` offers complete selections. The caller can use its
  own default or pin a choice and the menu revision. The existing
  `select` and `policy` still check the exact tree, grant and placement.
* `approved(subject, plan, paired)` confirms an independent decision on the
  original plan before first admission. Returning the plan ID and approval
  reference alone gives no authority to launch.

The port supports discovery, command plans, start, list, inspect, logs and
stop. It sees only that subject's work. Private service exceptions stay
inside the controller. The paired owner retains oversight.
Commands can run in the background. The grant authority can also enable
reviewed Terminals and separate input control. The standalone fixture
keeps its command-only scope. Handoff, promotion and spending extensions
remain owner actions. Embeddings without `clients` disable binding. The private Process envelope still
accepts only the paired directory and native Thread adapter.

### Connection grants (WVE-357)

The cloud Compute object installs [scoped connection grants](grants/README.md)
on this same controller. The Dispatcher derives a verifier from a private
connection credential. SQLite resolves the subject. The embedded policy
intersects the grant with the installation's choices. Independent owner
decisions arrive through the paired directory. Admission updates usage,
the review and the Process in one transaction. Recovery of an accepted
Process uses the same service even after revocation.

The optional [hosted MCP adapter](../mcp/README.md) authenticates each
request before calling the private binding. The Dispatcher owns OAuth
consent. Compute still owns placement, approval and Process lifetime.

### Upgrades

The cloud authority adds grant and review tables alongside the Process
database. Existing records require no rewrite. The Process and pool keep the existing
`person` and Thread caller keys, operation names, fingerprints and receipts.
New subjects use `client:<subject>` with null Thread attribution. Preserve
the subject across reconnects and never reuse it for another principal.
Keep the same provider receipt database and pool identity. Old Process
records may contain ignored tool task and call IDs. The
[upgrade test](../test/process-client.test.ts) reopens a
[queued approval](../test/fixtures/process-before-356.json) recorded by
the previous controller on synthetic data.

## Approval and recovery

Offer only independently authorized combinations in the [owner menu](../../protocol/api/README.md#resource-selection).
The launch picker omits files-only offers. Resolve and validate resource
requirements again at plan time. Explicit placement only narrows the
Computer policy. A plan for a specific Computer never switches to another.

A plan reserves an ID and pins the command, caller, selection, revision,
environment, original grant, provider identity, price and time limit.
Review costs and placement before approval. Proposing does no provisioning.
Discard unapproved command bodies after 24 hours. The original request
key remains consumed. Retrying with that key cannot select new defaults.

An approved Process can still be queued. A durable ticket, a provider's
launch intent and its confirmed execution receipt are separate facts. A
lost reply is resolved by the original ID and key. Never issue a second
command to recover. A missing execution proof produces **Outcome unknown**
and retains the lease and files for investigation. Grant revocation blocks
new work and extensions. It cannot prevent reconciliation or publication.

The public state distinguishes exit from final publication. A stopped,
failed or successful command may spend time in `publishing`. A conflict
retains the directory and shows `conflict`. Fix the underlying conflict and
let the controller retry publication only. `published` can also reflect an
earlier checkpoint while the Process is running. The final receipt
determines when cleanup can proceed.

## Input and output

Pi can send input to its own interactive launch until the person types
or takes control. Every transfer advances an epoch. The person can
explicitly give input to one authorized Thread. Merely watching, restoring
a snapshot or reopening the same Block never transfers input. A Thread
receiving a handoff can read output and send input while authorized.
It cannot stop, extend or promote someone else's Process.

Use a new command key per effect. Input is fenced by the observed epoch
and serialized with control changes. A lost acknowledgement is uncertain
and cannot be replayed. The control table records only a digest of the
action. Shell echo, output and Pi tool arguments can reveal keystrokes.
Never type credentials into a shared Terminal.

The public log is a rolling 64 KiB tail with absolute byte offsets. Pages
carry up to 16 KiB or 128 chunks. Handle `gap` explicitly. For Terminals a
client may request a VT snapshot where supported and continue at its exact
cursor. The command result uses a separate bounded prefix. A Session Block
persists only the ID. Each observer keeps its own cursor and no input queue
survives disconnection.

## Time limits and sharing

Personal Computers default to no timeout. A managed Process starts with
one hour or a shorter provider limit. The warning starts five minutes
before the deadline, or immediately for a shorter run. A whole-hour
extension requires a published rate, a current grant, time on the provider
and room in both budgets. An explicit keep-alive choice tries one hour
at each warning. A refused automatic extension turns that choice off.
Charges and extension intent commit together. Unconfirmed time does not
authorize work past the prior deadline. These are reserved ceilings in
millionths of one account currency. Synthetic quotes do not measure
actual provider billing. A Sprite controller depends on connectivity.
Do not enable paid offers without an independently enforceable ceiling.

Compatible Processes share an installation only when the provider and
replica support it. Admission stays ordered. Brokered Git and exclusive
replicas keep a single writer. A [live PandoFS attachment](../../pandofs/README.md#shared-live-processes)
supports compatible commands and Terminals on a permanent Computer.
Its last writer owns final release. Managed fixtures simulate attachment.

## Verification

For an isolated client and dependency check, run the following with Node
22.19+ and the development dependencies installed.

```sh
node --test durable/test/process-client.test.ts durable/test/compute-grants.test.ts durable/test/compute-boundary.test.ts
```

For the wider checks also install Python 3 for the PTY test and the
pinned Rust toolchain. Run from the repository root.

```sh
cargo build --locked
export WEAVE_TEST_COMPUTE_HOST="$PWD/target/debug/weave-compute-host"
export WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave"
npm test --prefix durable
npm run test:worker --prefix durable
pandofs/build --test
```

The optional Host test runs a shell in a temporary directory. The Worker
test uses an isolated Dispatcher, two CLI clients and a pseudo-terminal.
The app runs paired-device tests with the same isolated Host. The
`processes` and `processBlock` UI flows use browser fixtures.
Docker needs a separate, explicit [test context and image](../../protocol/compute/README.md).
No live Sprite, cloud deployment or model account is required.
