# WVE-381 · Cloudflare Sandbox pilot

This is an isolated [Sandbox Zero](../../docs/research/2026-12-28-sandbox-zero.md)
experiment. The production Weave Worker, its classes, secrets and storage
are independent. Use the [native Linux sandbox API](https://developers.cloudflare.com/sandbox/get-started/)
with the managed Debian Trixie image. No Docker build or Sandbox SDK shim
is required. The Worker has only its own SQLite Durable Object namespace,
a random pilot grant and a short admission window.

## Scope

Pi Durable approves the same three shell commands as the Mac pilot. Compute
selects the Project Environment, records the command ID and decides when
the instance can be released. PandoFS Direct verifies input and applies
returns **on the controller**. The test adapter copies only the Compute
TypeScript sources and two generated fixture files into the VM. A warm call
omits the sources. Node recomputes their digest from disk before every
command. Only the named result of the selected step can come back. Neither
the client nor the Worker accepts arbitrary commands in this experiment.

The two allowed slots have separate owners. Each generation claims a step
and a process ID before dispatch. A lost reply can only look up the original
receipt. A failed or ambiguous command may leave the generation blocked.
A new generation must establish ownership after release. Old starts and
cross-generation stops are rejected. The Worker records the return before
responding and the pilot checks the source before requesting teardown.

The pilot tests the managed Node workload. It does not provide a general
Computer, arbitrary file synchronization, Linux-side PandoFS verification,
Rust, interactive PTY or cancellation. A full provider still needs the
protected verifier and supervisor in a prepared image. A stopped VM loses
its writable disk. [Cloudflare inactivity](https://developers.cloudflare.com/sandbox/concepts/lifetime/)
counts Durable Object activity, so a production long-running command needs
a separate keepalive and writer barrier. These short foreground requests
use a 30 s execution signal and a 120 s inactivity timeout.

## Local checks

From the repository root install the locked dependencies in `cloud`,
`durable` and `compute`. Set the native binary and Direct module variables
from the [pilot instructions](../../docs/research/2026-12-28-sandbox-zero.md#reproduce).
Use a Mac for the protected Agent file tools.

```sh
unset SANDBOX_IMAGE PILOT_KEY
cloud/node_modules/.bin/tsc -p cloud/sandbox/tsconfig.json
node --test durable/test/cloudflare-pilot.test.ts
PILOT_URL=simulation node --test --test-name-pattern='Agent continuity' durable/test/sandbox-zero.integration.ts
```

Miniflare uses workerd and SQLite. The simulated container runs the fixed
commands as local subprocesses in separate temporary directories using
the installed Node and Bash. Its process launch waits for completion.
Do not use its timing to estimate managed performance.

## Disposable deployment

Requires an approved budget and [Workers Paid](https://developers.cloudflare.com/containers/platform/pricing/).
Use an explicitly authorized profile with Workers and Containers write
access. Set `CF_PILOT_PROFILE`, `CLOUDFLARE_ACCOUNT_ID` and
`CF_PILOT_ACCOUNT_NAME` to the approved profile, account ID and exact
account name. Confirm permission to send the selected sources to that
account before the archive test. Keep credentials outside the checkout.
Use a clean Bash or Zsh shell with no API token overrides. Run only from
the repository root. The child CLI project uses the parent lockfile and
an explicit link to the installed parent dependencies for CLI discovery.

```sh
set -eu
set -o pipefail
umask 077
: "${CF_PILOT_PROFILE:?}" "${CLOUDFLARE_ACCOUNT_ID:?}" "${CF_PILOT_ACCOUNT_NAME:?}"
export CF_PILOT_PROFILE CLOUDFLARE_ACCOUNT_ID CF_PILOT_ACCOUNT_NAME
export XDG_CONFIG_HOME="$HOME/.config" DOCKER_CONTEXT=bazzite
export PATH="$PWD/cloud/node_modules/.bin:$PATH"
export PILOT_NAME="weave-wve381-$(openssl rand -hex 4)"
export PILOT_DIR="$(mktemp -d)"
cf auth whoami --profile "$CF_PILOT_PROFILE" | jq -e '
  .profile.name==env.CF_PILOT_PROFILE and
  any(.accounts[]; .id==env.CLOUDFLARE_ACCOUNT_ID)' >/dev/null
cf accounts get --profile "$CF_PILOT_PROFILE" | jq -e '
  .name==env.CF_PILOT_ACCOUNT_NAME and .id==env.CLOUDFLARE_ACCOUNT_ID' >/dev/null
cf containers applications list --profile "$CF_PILOT_PROFILE" | jq -e '
  all(.[]; .name != env.PILOT_NAME+"-linux")'
cf workers list --profile "$CF_PILOT_PROFILE" | jq -e '
  all(.[]; (.name // .id) != env.PILOT_NAME)'
node -e 'console.log(JSON.stringify({PILOT_KEY:require("node:crypto").randomBytes(32).toString("hex")}))' >"$PILOT_DIR/key.json"
test ! -e cloud/sandbox/node_modules && test ! -L cloud/sandbox/node_modules || exit 1
ln -s ../node_modules cloud/sandbox/node_modules
(cd cloud/sandbox && cf deploy --profile "$CF_PILOT_PROFILE" --secrets-file "$PILOT_DIR/key.json" --dry-run)
```

Check the generated name is unused and the dry run lists only Pilot,
BOXES, EXPIRES and PILOT_KEY. Do not use the production deployment script.
Deploy once, take the exact HTTPS origin without a trailing slash from
the deployment output and set `PILOT_URL`. The Worker accepts new work for
15 minutes from the dry-run build. Two slots limit concurrency to two standard-1 instances.
Each slot allows at most four generations. The continuity suite runs
the fixture first and the archive second, each with one recreation.

```sh
(cd cloud/sandbox && cf deploy --profile "$CF_PILOT_PROFILE" --secrets-file "$PILOT_DIR/key.json" --prebuilt)
```

```sh
: "${PILOT_URL:?Set the deployed origin}"
export PILOT_URL
unset SANDBOX_IMAGE
PILOT_KEY="$(jq -er .PILOT_KEY "$PILOT_DIR/key.json")" \
  node --test --test-name-pattern='Agent continuity on fixture' durable/test/sandbox-zero.integration.ts
# Only after fixture success and approval to transfer the Compute sources
PILOT_KEY="$(jq -er .PILOT_KEY "$PILOT_DIR/key.json")" \
  node --test --test-name-pattern='Agent continuity on Weave archive' durable/test/sandbox-zero.integration.ts
```

The diagnostics include bytes sent per request, the entire transport round
trip and time spent awaiting the Worker process handle. The outer Compute
start measurement includes the full remote command. The visibility clock
assumes synchronized machines. Inspect any retained return before deleting
the deployment. Once both tests have released their instances, verify
zero active instances, inspect the deletion preview and remove only this
run's Worker and owned application.

```sh
app_id="$(cf containers applications list --profile "$CF_PILOT_PROFILE" |
  jq -er '.[] | select(.name==env.PILOT_NAME+"-linux") | .id')"
cf containers applications instances list --profile "$CF_PILOT_PROFILE" \
  --application-id "$app_id" --state active | jq -e 'length==0'
cf workers delete "$PILOT_NAME" --profile "$CF_PILOT_PROFILE" --delete-containers --dry-run
```

```sh
cf workers delete "$PILOT_NAME" --profile "$CF_PILOT_PROFILE" --delete-containers --force
cf containers applications list --profile "$CF_PILOT_PROFILE" | jq 'map(.name)'
cf workers list --profile "$CF_PILOT_PROFILE" | jq 'map(.name // .id)'
unlink cloud/sandbox/node_modules
rm "$PILOT_DIR/key.json"
rmdir "$PILOT_DIR"
```

If you created a temporary sign-in, remove it after verifying teardown.
Keep existing profiles intact.
