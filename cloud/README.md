# One personal Weave installation on Cloudflare

The `weave` Worker serves a single Dispatcher. Each native Thread has a
Pi Durable Object and a single Pi journal. A separate object holds the
dedicated ChatGPT grant. The Mac CLI, Mac app and iPad app use their usual
signed connections. They do not need a Host to keep a Thread alive. Pairing a
device replaces its current Dispatcher and does not migrate previous work.

## Build and configure

Use Node 24, jq, Cargo and read access to the private PandoFS repository.
The build resolves its TypeScript client through `pandofs/Cargo.lock`. The
bundle check requires the private service and rejects the local simulator.
From the Weave root, use the two package lockfiles and run the isolated tests.

```sh
npm ci --prefix durable
npm ci --prefix cloud
cargo build -p weave-cli
export WEAVE_TEST_TREE_CLI="$PWD/target/debug/weave"
cd cloud
npm test
export XDG_CONFIG_HOME="$HOME/.config"
export PATH="$PWD/node_modules/.bin:$PATH"
cf auth whoami --profile personal
```

Use the dedicated `personal` profile. In the dashboard select **Personal**
and export the full account ID from its URL as `CLOUDFLARE_ACCOUNT_ID`.
The deployment script checks the profile, exact ID and live account name
before passing any installation secrets to `cf`. The default profile also
lists an individually named account. It is a separate account. Check the
Worker name, bindings and subdomain before every deploy.
The account must have R2 enabled. Create `weave-personal-tree` as a new
private Standard bucket on that same account. Check public development
access and custom domains are off. Leave lifecycle expiry, CORS, public
caching and other writers off. Keep the bucket dedicated to this tree.
Give the service only the Worker binding. No S3 keys are needed.
Only on first installation run `npm run owner -- init https://weave.YOUR-SUBDOMAIN.workers.dev`
with the actual origin. This exclusively creates a mode-0600 file under
`$XDG_CONFIG_HOME/cloudflare/weave/production.json`. Keep it in protected
operator storage. The independent random bearer authorizes pairing and grant
administration. Losing the sealing key makes an existing grant unreadable.
Never paste either into an app, logs or command-line arguments.

```sh
cf workers list --profile personal
./deploy --dry-run
# Check all five SQLite classes, R2, hidden secrets and active work.
./deploy --publish
npm run owner -- status
```

Keep preview URLs and invocation logging disabled. An unauthenticated GET
returns 404. Status checks the authenticated service, connected devices and
inference policy without opening a Thread or refreshing OAuth.

## Working Tree files

Create the empty history once, after checking the deployed binding and
confirming an unused bucket. File access works independently of model sign-in.

```sh
npm run owner -- tree-initialize initialize-empty
npm run owner -- tree-status
npm run owner -- tree-verify
```

The first command reserves a fixed empty genesis. Repeat that exact command
after an interrupted initialization. On success it returns the **current**
head. Do not run it to recover missing data. Normal reads, deployment and
restarts never create a tree. `tree-verify` checks every retained revision
against R2. Retain an independent record of the last confirmed revision
number and hash when checking for rollback. The Tree object checks continuity against its last confirmed revision
after a restart. A brand new object with no independent anchor can still
accept a consistent older copy.

Open **Working Tree files** from Home or search for it with ⌘K. The Mac and
iPad can edit UTF-8 text up to 256 KiB per file. A failed save retains the
draft in the open window. Retry the identical operation if the reply was
lost. A conflict offers a separate copy or explicit reload. The CLI can
read larger files in chunks and write binary data.

```sh
weave tree ls
# Use the exact revision from ls. Keep the key for a retry of this edit only.
printf 'First line\n' | weave tree write notes/hello.md --create-only --expected "$revision" --key example-1
weave tree read notes/hello.md
```

Paired devices reach the single `working` tree through the signed directory.
Pi tools use a separate scoped client. No Thread, running Computer or model
grant is needed to browse, create, rename or remove files. The bucket is
private. Its administrators and the service can read the files. Removing a
file retains its history. There is no PandoFS client-side encryption in this
profile. Exclusions such as `.git`, `.env`, private key names and build caches
are a path policy. They cannot detect a secret in a normal source file.

### Independent recovery

Pause all writers and choose a new directory in private storage. Only the
owner terminal can request a flat archive. The Worker reads objects with
their original ETags. It refuses unexpected keys. The terminal writes
`pandofs.private` last and aborts if the head changed. A copy can include
abandoned uploads. Treat the whole export as private, including failed
attempts. Keep incomplete directories separate from verified backups.

```sh
# From cloud/, after building the bundle
npm run owner -- tree-backup "$new_directory"
# Use the exact pinned PandoFS source and build the independent reader.
manifest="$(jq -r '.compilerOptions.paths["@pandofs/contracts/private"][0]' ../pandofs/dist/tsconfig.json)"
root="$(dirname "$(dirname "$(dirname "$manifest")")")"
CARGO_TARGET_DIR="$PWD/dist/reader" cargo build --locked --manifest-path "$root/Cargo.toml" --example recover_private
reader="$PWD/dist/reader/debug/examples/recover_private"
"$reader" --private-service --tree working --bucket-copy "$new_directory" --since "$trusted_id" --restore "$restore_directory"
```

Compare the last printed ID with the independently recorded head. Choose
an absolute destination with no symlinks outside the archive. The reader
requires a fresh restore directory. Use `--revision "$older_id"` to
restore a previous snapshot. Set `WEAVE_TEST_PRIVATE_READER="$reader"`
for `npm test` to exercise this offline path as well.

To rehearse recovery, `npm test` copies the R2 objects into a new isolated
installation without Durable Object state. It checks historical receipts and
the current file, corrupts a copy and checks that access fails. The original
bucket stays intact. In an incident preserve the whole original bucket,
including metadata, head, intent and history pages. Stop writers. Verify a
consistent copy in isolation and compare the expected head before restoring
service. File history alone does not restore device identities, the grant,
Pi journals, Processes or unpublished edits.

After building both bundles, run the two-device WebKit check from the root.

```sh
pandofs/build --cloud
cd app
bun run build
WEAVE_TEST_PANDOFS="$PWD/../pandofs/target/debug/pandofs" WEAVE_TEST_PRIVATE=1 bun run ui:cloud
```

## Run a command or Terminal

Files work independently of compute. A Computer requires one explicitly
funded, disposable [Fly Sprite](https://docs.fly.io/sprites/sprites-2/overview).
An owner can prepare it on the Mac, then go offline. The Worker handles
the launch, Terminal and recovery. Preparing the next Computer needs the
owner terminal again. A paired device cannot create machines, change limits
or request another allowance. There is no standing Fly organization key in
the service.

From `cloud/`, use the existing personal `flyctl` sign-in. Verify the
organization and check that the tree and the previous Computer are clear
before authorizing paid work.

```sh
npm run --silent owner -- tree-status
npm run --silent owner -- computer-status
flyctl sprites list --org personal --prefix weave- --json | jq -r '.org.name'
# Only after authorizing the spend, with the verified name from above
npm run --silent owner -- computer-provision "$personal_org"
```

The command prepares one cold, private Linux machine with 1 vCPU,
1 GiB of memory, a 10 GiB disk and a 60-second idle setting. The owner
sets a USD 0.10 monthly [spend limit](https://docs.fly.io/sprites/sprites-2/spend-limits)
on that new machine and verifies it before handing it over. Weave reserves
the whole allowance for one Process. **The actual bill can exceed that amount.** Metering
can lag and cold storage is billed separately, including during recovery.
The [two-hour grant](https://docs.fly.io/sprites/api/2026-12-01/tokens/mint-a-token)
is restricted to read, exec, start, stop and destroy on the verified
Sprite ID. The Worker stores it sealed. An unused grant closes at
`startBy` (about 50 minutes after creation). Times are Unix milliseconds.

On the Mac or iPad, choose **Home → Open Process → New Process**, choose
**Command**, **Background** or **Terminal**, then **Review placement**.
Check the Working Tree revision, Computer and spending before **Approve
and start**. Reopen the Process from the other device to follow output
or take control. Closing a view leaves it running. Exit the shell or
explicitly stop it to publish. The maximum duration is one hour.

Alternatively, use a fresh key from a paired Mac. Reuse the key and exact
arguments if a reply is lost. A changed proposal requires a fresh review.

```sh
weave process resources
key="$(uuidgen)"
weave process terminal --shell bash --key "$key" --plan
# Repeat without --plan to confirm interactively
weave process terminal --shell bash --key "$key"
weave process attach "$process_id"
# Ctrl-] detaches
weave process inspect "$process_id"
```

Each launch gets one exclusive copy of the approved tree, limited to
64 files, 128 entries including directories, 256 KiB per file and 1 MiB
total. Weave checks the selected revision before requesting a paid machine
and before offering a new plan. An oversized tree still supports file edits.
Keep supported files in the initial working directory. Direct edits
from devices continue against R2. They do not appear in a running shell.
Only regular files and the executable bit transfer. [Local-only paths](../pandofs/paths.json),
including `.git`, `.env` and build caches, stay out and disappear on
disposal. Do not put secrets in commands, logs or ordinary files.
Use trusted code. The Sprite can reach the network and sees the checked-out
contents. It receives no R2 credential, provider grant or Weave bearer.

### Recovery and cleanup

Even after a nonzero exit or cancellation, Weave requires a confirmed exit,
stops the machine cold, starts the collector alone, compares two scans and
stops it again. It retains the exact bytes, operation and approved base
through publication. Only a matching receipt and verified checkout permit
normal disposal. After a lost reply, check `computer-status` and the existing
Process before doing anything else. Never run the original command again
to recover publication.

- With `pending.digest`, save the stopped copy to a new private directory.
  If a newer revision won, inspect both. To retain the current files and
  import the stopped files under a separate `Recovered-…/files/` folder,
  explicitly confirm the digest. The combined tree must fit the same limits.
  If the current files change again, inspect the latest revision before
  repeating. Wait for the Process to show a published revision.
- With `captureTicket`, collection failed twice before usable bytes were
  staged. Preserve the machine. Investigate unsupported files, links, size
  and provider failures. Keep a separate copy of any irreplaceable edits.
  If it is safe and there are at least ten minutes left on the grant, the
  owner can authorize **one** more paid scan. This cannot resume the command.
- With an unknown launch, uncertain provider state, expired grant or
  unsuccessful cleanup, retain the machine and receipts. Check the exact
  name, ID, owner label and state with the personal Fly account. A timeout
  cannot prove the command stopped, the files were saved or the disk was
  deleted. Do not authorize another machine over unresolved work.
- Once `retired`, revoke the child using the saved name. The owner tool
  checks absence independently. Local allocation receipts under
  `$XDG_CONFIG_HOME/cloudflare/weave/computers/` contain resource and child IDs.
  Keep them private, including after an interrupted handoff.

```sh
npm run --silent owner -- computer-status
# Use only the action matching the verified state
npm run --silent owner -- computer-rescue "$new_directory"
npm run --silent owner -- computer-keep-both "$digest"
npm run --silent owner -- computer-retry-capture "$capture_ticket"
npm run --silent owner -- computer-revoke "$retired_name"
```

## Administer devices

Run `npm run owner -- pair "My iPad"` or `npm run owner -- pair "My Mac"`.
Open the five-minute, single-use link in Weave on that device. Keep codes
private. The Mac app and CLI share a Secure Enclave identity. The iPad
uses its own identity. Check `npm run owner -- status` after pairing. To
disconnect one device and invalidate its identity use
`npm run owner -- revoke-device DEVICE_ID`. The bearer stays off the device.

## Subscription

This installation uses Pi’s [Sign in with ChatGPT](https://docs.pi.dev/latest/subscriptions)
through the public [Responses API](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference).
It is a personal, self-hosted service. Access depends on the signed-in account
and the models available to it. The installation cannot accept API keys,
switch to metered API billing or borrow credentials from a Host.

From `cloud/`, check `npm run owner -- status` first. For a new grant, run
`npm run owner -- login` in an interactive terminal. Open the local URL
on this Mac within ten minutes. Review Weave on `auth.openai.com` and sign
in with the intended ChatGPT account. The browser returns a single-use
code to a random loopback port. Leave the terminal open until the
installation confirms the sign-in. Never share the link or paste the
callback into a chat. No token or verifier goes to a paired device.

`configured` confirms the grant is stored. `inference` stays `blocked` until
the operator explicitly verifies plan access. After authorizing one short
use of the subscription, run the following commands.

```sh
npm run owner -- check-subscription
npm run owner -- status
```

The check lists available models, requires `gpt-6.3-astra`, then asks for
the literal reply `WEAVE_OK` once with no files, history or tools. Only
the exact completed response enables turns. A durably recorded attempt
prevents an automatic retry after a disconnect. A `pending` result means
the upstream outcome may be unknown. A `failed` result includes a phase
and, where available, an HTTP status. Do not repeatedly sign in to work
around a refusal. Inspect the failure first.

The checked-in `CHATGPT_INFERENCE=verified` requires both a verified grant
and permission to send. To block all inference at deployment, omit this
binding. Paired users can still replay, cancel and work with files. A
blocked submission never enters Pi’s queue. To remove the active grant,
run `npm run owner -- revoke-grant`. That immediately fences access on
Weave, forgets the stored tokens and attempts upstream revocation. If
revocation is uncertain, remove the authorization in ChatGPT as well.
Previously sent requests can finish. The installation retains its host
identifier and verified registration for the same account.

One turn admits up to 24 provider requests. Each has a 240-second timeout
and no automatic model retry. The [plan route](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
rejects `max_output_tokens`. Weave monitors streamed output and rejects
responses exceeding 4,096 reported output tokens or 16 KiB of deltas.
These checks limit what Pi accepts. The provider can count tokens generated
before cancellation. Templates may impose smaller allowances.

The dedicated Personal installation passed its single live subscription
check on 18 December 2026 (15 input tokens and 7 output tokens). The
earlier installation was disabled. Its new authorization was revoked and
both pairings removed. The legacy Codex grant stays sealed there.

See [the local harness](../durable/cloud/README.md) for synthetic model,
authorization, replay, schedule and restart tests.
