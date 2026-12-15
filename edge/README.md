# Weave Edge

Use one optional Worker deployment for one Dispatcher. A public sender can POST
to a published rule while the Dispatcher is offline. The Dispatcher connects
outbound to collect deliveries. The Worker has no path into a Host, a private
webhook endpoint, Tailscale, the credential store or APNs.

## Run locally

Use Node 24 and npm. In `edge/` run:

```sh
npm ci
npm run typecheck
npm test
npm run build
```

The Worker tests run inside workerd. To exercise an actual CLI and a local
Worker together, first build `weave-cli` and run the following from `edge/`.
It sends GitHub and Standard Webhooks fixtures to a temporary Worker while
the Dispatcher is down. It checks locked restart, signature verification,
deduplication, a one-second rule deadline, unpublishing and revocation.
Both services use loopback and temporary state. The optional argument is
the path to the binary.

```sh
node test/roundtrip.mjs ../target/debug/weave
```

## Deploy deliberately

The [Worker configuration](cloudflare.config.ts) uses the
[Cloudflare CLI](https://developers.cloudflare.com/cf/projects/).
Decide where the Worker should live and choose a unique Worker name before
deploying. Check that the active profile is for the intended account with
`cf auth whoami`. A Worker needs a public HTTPS address. Check the account's
workers.dev setting or configure a dedicated HTTPS domain separately.
Running Weave, creating a rule, building the Worker and enrolling the Dispatcher
never deploy a Worker or change DNS.

Create a random, single-use enrollment secret in a private directory outside
the checkout. Run these commands from `edge/`. The final command creates or
updates the public deployment. Inspect the dry run first.

```sh
umask 077
keys=$(mktemp -d)
openssl rand -hex 32 > "$keys/token"
printf 'ENROLLMENT=%s\n' "$(cat "$keys/token")" > "$keys/worker.env"
./node_modules/.bin/cf deploy --dry-run --secrets-file "$keys/worker.env"
./node_modules/.bin/cf deploy --secrets-file "$keys/worker.env"
```

On the Dispatcher, unlock the credential store and enroll with the origin the
deployment reports. Transfer only the token file privately if the Dispatcher
runs elsewhere. Use the exact same token contents. Without `--token-file` the
CLI prompts. Avoid shell arguments, clipboard history, Git and logs for secrets.

```sh
weave credentials unlock
weave edge enroll https://hooks.example.org --token-file /private/token
weave edge status
weave rules publish checks
weave edge status --json
weave rules list
```

Wait for `synced: true` before handing the new public URL to the sender.
Use the rule's existing signing secret, never the enrollment token. Choose
JSON and the appropriate events in the provider. For example a GitHub
`check_run.failed` rule consumes completed check runs. Set a signing secret
per rule. The private URL remains usable. Delete the temporary token and
deployment secret files after confirmation. The Dispatcher discards the
one-time secret once the Worker accepts its keys. The Worker stores a hash of
each consumed token and will refuse reuse, even after revocation.

The Worker must see the incoming HTTP request. Keep request and body logging
off and protect the opaque URL. The encrypted queue does not protect against
someone controlling the running Worker. See the
[Dispatcher spec](../docs/specs/wve-175-dispatcher.md#public-webhooks-wve-117)
for the trust boundary and limits. Synchronous challenges need a dedicated
provider adapter. The Edge handles asynchronous deliveries only.

## Operate and recover

- `weave edge status` and Settings → Connections show the last observed
  queue, oldest receipt, retries, overloads, rejected and expired counts.
  Disconnected figures may be stale. `weave rules history` shows the
  Dispatcher's authenticated results. An HTTP 202 only confirms storage.
- After a restart run `weave credentials unlock`. To stay unlocked across service
  restarts, use `weave credentials unlock --remember-until-reboot` locally with
  the updated Linux systemd unit. Locking, stopping the service or rebooting
  clears the retained key. The Dispatcher reconnects
  with its stored keys and drains eight at a time. For a bad enrollment
  secret repeat enrollment for the same origin before the first confirmed
  sync. After confirmation the pinned keys are required.
- A 429 or 503 means the sender should retry. Check the provider for missed
  deliveries. GitHub polling covers the configured branch if authorized.
  Receipts expire from the Edge after 72 hours. Rules still use their own
  maximum event age. Decide whether an expired event warrants a deliberate
  `weave rules rerun RECEIPT_ID`.
- `weave rules unpublish checks` disables the public route locally immediately.
  The Worker stops accepting it when the next route sync completes. Old
  queued deliveries cannot start work. Rotating the private key or removing
  the rule also unpublishes it. Publish again to obtain a fresh URL.
- `weave edge revoke` invalidates all public routes locally and requests
  removal of the encrypted queue and revocation of the pinned keys on the
  Worker. Keep the Dispatcher unlocked until status shows no enrolled Edge.
  Use a fresh deployment secret for the next enrollment.
- If a Worker is permanently unavailable, `weave edge revoke --local-only`
  deletes local keys and routes. This cannot remove public routes or queued
  data remotely. Disable the old Worker and sender independently. Without
  the original keys, encrypted deliveries cannot be recovered. Restore the
  Dispatcher database and the means to unlock it from a trusted backup, or
  enroll a new deployment and update the senders. Avoid running two restored
  copies concurrently. Changing the deployment secret alone cannot replace
  a pinned Dispatcher.
