# Weave cloud pilot

The [PandoFS staging build](../../pandofs/README.md#cloud-storage-rehearsal-wve-343)
adds scoped file access through the local R2 emulator. The default Worker
build has no private storage dependency.

This is a **local workerd stage**. Keep the installed Dispatcher, Pi process, device credentials and Thread directories independent of it. There is no public deployment or data migration in this change. WVE-326 covers separately authorized live verification.

Run `npm ci --prefix durable` with Node 24. To exercise the real Rust client too, from the checkout root use the following commands.

```sh
client=$(cargo test -p weave-host-client --test cloud --no-run --message-format=json |
  jq -r 'select(.executable != null) | .executable')
test -x "$client" && WEAVE_TEST_CLOUD_CLIENT="$client" npm run test:cloud --prefix durable
```

The harness generates an operator key, listens on IPv4 loopback, creates fresh SQLite storage and discards it on exit. The Rust test generates its own software key. Miniflare blocks external traffic or supplies an explicit synthetic provider. The login and model tests use the actual bundled Pi device flow and the Codex SSE adapter against those responses. Neither a subscription nor a Fly account is needed.

## Connections and authority

- The only public client path is the existing Dispatcher WebSocket. The two supported subprotocols are `weave-dispatcher` and `weave-dispatcher-carry`. Only native clients and the app's origin may upgrade. An authenticated carry is bound to one reserved route.
- One personal Dispatcher Durable Object owns offers, device identities, the directory, Project discovery and native schedule delivery. Expiring offers are single-use. A fresh challenge and a signature over the Dispatcher ID, device ID and nonce are required per subsequent connection. Removing a device invalidates its active sockets. A local Host never has to answer.
- Each reserved Thread ID names a separate Pi authority. It has its own SQLite-backed Pi journal, approval receipts, queue and recovery alarm. Public WebSockets hibernate on the Dispatcher. They retain a cursor and a connection identity. Reattach to repair a lost stream. The directory stores only the existing owner projection and reservation data.
- Schedule creation binds the exact Thread ID, including when selected by Bot name. Use a five-field cron expression and an IANA time zone or a future one-off time in milliseconds. The default zone is UTC. Missed runs coalesce, with a one-minute grace period and a seven-day lookback. Overlapping occurrences skip. Three consecutive failures pause a schedule. Removal leaves admitted turns alone.
- The operator can deliver a trusted event using `triggers/deliver` with a stable source key, prompt and either Thread ID or Bot name. Validate vendor signatures upstream. Reusing a key with different input fails. This endpoint is for trusted operator traffic only. A pending delivery holds a command key and pre-admission cursor. A lost reply can only retry that exact submission. Pi's entries determine the outcome.

## Operator controls

Use separate protected bindings for the canonical HTTP(S) origin `PUBLIC_URL`, the randomly generated 32-byte operator bearer `OWNER_KEY` and the unrelated AES-256 key `MODEL_SEAL`. Encode both keys in unpadded base64url. Keep them out of clients, arguments, logs and repository files. Workerd uses SQLite Durable Object bindings `DISPATCHERS`, `THREADS` and `MODEL` for `Dispatcher`, `Authority` and `ModelGrant` in `entry.ts`. The Pi bundle uses `nodejs_compat` for its static OAuth adapters and request compression.

Operator requests use authenticated JSON POSTs under `/owner/` with no browser Origin. There is no equivalent device RPC. `devices/offer` accepts an optional name and returns the WebSocket URL with a five-minute code. `devices/list` returns device metadata. `devices/revoke` takes a device ID. Empty requests use `{}`.

The model grant belongs exclusively to this installation. `model/status` reports whether it is present or signing in. An authorized future login uses `model/login` with `{"confirm":"device-code"}` and a protected streaming connection. Only the human operator should see the URL and one-time code. Never open that URL automatically. Wait for the final configured flag. An interrupted login may require a new code. Check status before retrying.

`model/revoke` deletes this installation's grant and fences late sign-in and refresh replies. It does not revoke the upstream account or recall a request already sent. Only ModelGrant can update a stored refresh token. Each model invocation needs a current access token. Pi limits a turn to 24 requests of up to 4,096 output tokens each. There is no API-key fallback. This path has only been tested against local substitutes.

## Computers in the optional local build (WVE-343)

The R2 stage uses the same Process service, ComputerPool, launch approval,
bounded logs, lease receipts and Sprites session parser as Node. The
`Compute` Durable Object owns a single managed Linux slot and drives recovery
from alarms. It is separate from both Pi and the Dispatcher. The person port
is reachable through a signed directory connection. The agent port derives
its identity from the calling Thread. Plans are cheap and provision nothing.
The only offer reserves simulated credit for one hour at most. It cannot be
extended. There is no paid offer.

### Spend controls (WVE-345)

The optional build requires `COMPUTE`, `SPRITES_TEST_PORT`, two distinct
disposable fixture keys (`SPRITES_TEST_TOKEN` and `SPRITES_TEST_LIMIT_TOKEN`)
and two positive, integral amounts in simulated cents. `SPRITES_TEST_POOL_CENTS`
limits the whole installation. `SPRITES_TEST_LIMIT_CENTS` sets the reservation
and simulated monthly spend limit on each new Sprite. The allowance cannot
exceed the pool. Missing or invalid configuration disables compute and
leaves direct file access available.

Planning holds no funds. Changing either amount invalidates outstanding
approvals. Claim and debit are a single SQLite statement shared by devices,
Pi and Bots. Exhaustion blocks the next allocation. A lost reply or failed
run keeps its debit through restarts. The ledger never resets automatically.
Read `POST /owner/compute/budget` for configured, reserved and remaining
credit. Its `invoiceCap` is always false.

The fixture creates a cold Sprite. It checks ownership and configuration,
records intent, sets the spend limit once with the separate provisioner
credential, then verifies the response and re-reads the Sprite before start.
A missing, changed, exhausted or unsupported limit prevents startup. The
provisioner key is never used for execution.

[Fly's monthly spend limit](https://docs.fly.io/sprites/sprites-2/spend-limits)
requires an administrator or full organization token. Enforcement can lag,
excludes cold storage and resets monthly. It cannot bound the final invoice.
Keep the cloud provider disabled pending independently scoped provisioning,
an agreed billing boundary, external monitoring and authorization for live
measurement. Never use provider spend estimates as refunds. Do not restore
the ledger independently of deployment and provider state.

Only a loopback endpoint is accepted. The fixture
intercepts every outbound request including WebSocket upgrades and executes
only fixed examples in a temporary directory. It requires Python 3 and Bash.
The model sees `weave_shell` and the native Process controls. It receives
neither provider tokens nor a storage credential.

A fresh lease gets an exclusive copy of the approved revision in a private
temporary directory. The helper transfers files over framed stdin and
stdout with the environment cleared. The service verifies the approved
position again immediately before launch and records intent before sending
argv. A lost session receipt cannot cause a new exec. On an observed exit,
including cancellation and nonzero status, the helper inventories twice,
rejects changing or linked files and excludes local-only paths. It journals
a bounded payload in the Compute object before asking the Tree to publish.
Retry uses the original operation and payload. Only a receipt lets the
service discard the payload, detach and delete the owned Sprite. An
unconfirmed launch or a publication conflict retains recovery evidence.
A newer independent revision always needs a new plan.

The fixture has no surviving descendants. A double scan cannot prove that
background writers have stopped on a live machine. Before a live provider
can dispose of a writable copy it needs verified quiescence, a tested
reconciliation and rescue path, and an enforceable spend ceiling.
This stage does not claim live bidirectional sync or an online personal
Computer. Neither a real endpoint nor a billing credential is configured.

## Rehearse the handoff (WVE-344)

With Node 24, Rust, jq, Bun, Python 3, Bash and read access to the pinned
private PandoFS dependency, run these commands from the repository root.

```sh
npm ci --prefix durable --ignore-scripts
(cd app && bun install --frozen-lockfile)
npm run rehearse:cloud --prefix durable
```

The command rebuilds the synthetic Worker, bundles the app's actual
`HostStore`, Dispatcher connection and native Thread views and runs them
as two isolated devices with ephemeral WebCrypto keys. The test uses two
independent loopback installations. All external model and Sprite traffic
is intercepted. It fails if a required dependency or the optional build
is missing. It does not read the Mac app's pairing or write to the Keychain.

1. Create a Thread in the first installation and keep its signed pairing.
   In the second, pair the MacBook and iPad clients separately. Both must
   see zero Hosts. Have the MacBook request a file edit, then close both
   clients and restart workerd.
2. Reopen only the iPad client, locate the outstanding decision through
   Home's directory and turn the Thread into a Bot. Check that the same
   edit is still pending, answer it and confirm no Computer was contacted.
   The standing instructions first reach the model on the following turn.
   Approve a separate shell call that prints the new input and writes an
   output file. Verify the published revision, read the file back through
   Pi with no Computer and check the private result at the model boundary.
3. Schedule a second Bot, disconnect the iPad and check that both devices have
   zero connections when it wakes. Reopen the MacBook, compare the
   transcript, recover the Process logs, observe one run, restart again
   and retire the schedule. Expect one Sprite creation, command and
   deletion. The full contract suite below also drops launch, publication,
   deletion and trigger responses.
4. Revoke both trial devices and the separate grant. Restart workerd and
   verify revocation persisted. Reopen the first installation using its
   untouched key, verify its original history and continue the conversation.

To include the Rust connection and PandoFS format checks in the contract
suite, run the client build above, then use the following additional steps.

```sh
pandofs/build --test
pandofs/build --cloud
test -x "$client" && test -x pandofs/target/debug/pandofs &&
  WEAVE_TEST_CLOUD_CLIENT="$client" WEAVE_TEST_PANDOFS="$PWD/pandofs/target/debug/pandofs" \
  npm run test:cloud --prefix durable
```

### Rendered handoff

After `rehearse:cloud`, with Playwright's WebKit installed, run
`(cd app && bun run build && bun run ui:cloud)`. This loads the built app
in two clean WebKit contexts at MacBook and iPad sizes. It pairs through
the form on each device, without mock UI data or registered Hosts. It
names a waiting Thread on the tablet, finds the original approval under
the Bot’s name on the Mac, approves the edit, runs one approved command
and opens its Process to verify output and publication.

Only the synthetic installation is reachable. The browser harness supplies
the bundled assets in memory. A loopback Node WebSocket stands in for each
native socket and the two pages generate independent temporary WebCrypto
keys. The Worker's origin checks are unchanged. Set `WEAVE_TEST_CLOUD_SCREENS`
to a fresh directory to save screenshots of this synthetic run after pairing.

## Boundaries for a future pilot

The rehearsal covers the app's protocol paths on loopback. It does not
exercise physical device backgrounding, a public network, a live account
or provider billing. Machine connections, legacy Host Sessions, push
delivery and public webhook ingress still require separate verification.
The optional homelab Computer need not be online for any tested step.
Keep `cloud-1` disconnected. Never redirect the trial to an installed
Dispatcher as an automatic fallback.

- **Pairing and recovery (WVE-345).** Save open edits. On each updated
  device choose **Connections → Open cloud trial** before entering the
  one-time trial offer. An unpaired device also has this choice on the
  pairing screen. A reload disconnects this window and leaves work running.
  **Return to main pairing** on either screen reopens the original device
  identity without a code. Forget and revoke the trial separately after
  draining it. The Mac CLI continues to use the main pairing.
  Keep the previous service available and a separate
  way to issue pairing codes. Pairing changes neither move nor merge
  journals. Keep one owner for each active Thread, Bot and schedule.
- **Storage.** The target is a scoped Tree service with R2 behind it, usable
  while every Computer is offline. The current R2 binding accepts only the
  explicit unencrypted development fixture on loopback. Keep personal data
  out until WVE-328, production transport, scope isolation and a tested
  restore path are complete. The existing S3 transport still refuses
  cloud endpoints.
- **Identity and cost.** Live verification requires separate approval,
  a dedicated Pi device sign-in, protected keys, enforced limits and a
  verified cleanup path. Do not copy the homelab grant or forward a
  provider credential to a Computer. WVE-326 should measure request and
  active time, storage operations and actual Sprite usage, then repeat the
  handoff with the installed Mac and homelab unavailable to the iPad.
- **Stop or roll back.** Pause new triggers first. Reconcile any accepted
  submissions by their original keys. Inspect active Processes, recover
  unpublished edits, verify receipts and release only known idle leases.
  Preserve uncertain work, journals, keys needed for recovery and the
  storage snapshot. Revoke the trial's device credentials and model grant
  when drained. Use the independent previous pairing to resume its work.
  Do not resubmit an uncertain command or duplicate schedules across the
  two installations.
