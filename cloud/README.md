# One personal Weave installation on Cloudflare

The `weave` Worker serves a single Dispatcher. Each native Thread has a
Pi Durable Object and a single Pi journal. A separate object holds the
dedicated ChatGPT grant. The Mac CLI, Mac app and iPad app use their usual
signed connections. They do not need a Host to keep a Thread alive. Pairing a
device replaces its current Dispatcher and does not migrate previous work.

## Build and configure

Use Node 24. In a trusted terminal at the repository root, install both
lockfiles and build the bundle. This also checks that local test providers
are absent.

```sh
npm ci --prefix durable
npm ci --prefix cloud
cd cloud
npm run check
export XDG_CONFIG_HOME="$HOME/.config"
export PATH="$PWD/node_modules/.bin:$PATH"
cf auth whoami --profile default
```

Select the verified personal account in `CLOUDFLARE_ACCOUNT_ID`. Check the
target account, Worker name, bindings and subdomain before every deploy.
Only on first installation run `npm run owner -- init https://weave.YOUR-SUBDOMAIN.workers.dev`
with the actual origin. This exclusively creates a mode-0600 file under
`$XDG_CONFIG_HOME/cloudflare/weave/production.json`. Keep it in protected
operator storage. The independent random bearer authorizes pairing and grant
administration. Losing the sealing key makes an existing grant unreadable.
Never paste either into an app, logs or command-line arguments.

```sh
secrets="$XDG_CONFIG_HOME/cloudflare/weave/production.json"
cf workers list --profile default
cf deploy --profile default --dry-run --secrets-file "$secrets"
# Review the resolved deployment, including all existing SQLite classes.
cf deploy --profile default --secrets-file "$secrets"
npm run owner -- status
```

Keep preview URLs and invocation logging disabled. An unauthenticated GET
returns 404. Status checks the authenticated service, connected devices and
inference policy without opening a Thread or refreshing OAuth.

## Administer devices

Run `npm run owner -- pair "My iPad"` or `npm run owner -- pair "My Mac"`.
Open the five-minute, single-use link in Weave on that device. Keep codes
private. The Mac app and CLI share a Secure Enclave identity. The iPad
uses its own identity. Check `npm run owner -- status` after pairing. To
disconnect one device and invalidate its identity use
`npm run owner -- revoke-device DEVICE_ID`. The bearer stays off the device.

## Subscription

The dedicated sign-in command is `npm run owner -- login`. Use an interactive
terminal and complete the code on the provider's site yourself. Check status
after any interruption. `npm run owner -- revoke-grant` forgets the local
grant and fences old responses. Revoking the upstream authorization is a
separate account action. Never import the credentials of a CLI or a Host.

**Live inference is blocked.** Both Thread admission and the credential
broker deny model work unless the deployment explicitly enables it.
A fresh submission cannot be queued for future transmission. A configured
grant only indicates a completed sign-in. Keep `CHATGPT_INFERENCE` blocked
until the operator authorizes live use and the subscription route is verified.
There is no fallback API key or model provider.

On 18 December 2026 the dedicated login completed, but the subscription
endpoint refused the Cloudflare Worker before model output. Streaming HTTP
and a WebSocket upgrade both encountered HTTP 403 responses. The HTTP
response contained HTML. This evidence cannot identify a particular access
rule. Pi used the Codex subscription route. OpenAI separately documents
[ChatGPT plan access for hosted apps](https://developers.openai.com/siwc/token-sharing-open-source)
and [inference for that integration](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference).
Do not assume that grant or endpoint is interchangeable with Pi's. Confirm
hosted eligibility with the provider before any new live inference check.
Do not relay the token through a Computer.

See [the local harness](../durable/cloud/README.md) for synthetic model,
authorization, replay, schedule and restart tests.
