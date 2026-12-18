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
The fixture advertises one small Computer with a synthetic zero price and a
one-hour limit. There is no paid offer.

The test additionally supplies `COMPUTE`, `SPRITES_TEST_PORT` and a disposable
`SPRITES_TEST_TOKEN`. Only a loopback endpoint is accepted. The fixture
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
