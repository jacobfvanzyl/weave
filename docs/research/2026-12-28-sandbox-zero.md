# WVE-381 · Sandbox Zero

**Partial validation, 28 December 2026.** A native Pi Durable Thread on the Mac
edited files, ran two builds in the same execution environment, read back the
result and continued on a new instance after reclamation. The pilot used the
real Agent workspace, Projects CLI, Compute supervisor and PandoFS Direct
verifiers with deterministic model replies. Linux Docker and Fly remain open.
There is no change to the default Agent, named Computer CLI or deployments.

## What the pilot exercises

The [pilot](../../durable/test/sandbox-zero.integration.ts) creates an isolated
Projects catalogue and calls `weave-projects init --json`. Owner configuration
maps a Project ID to an Environment over a reusable default. A prepared image
ID serves as the version. No Project code supplies Docker arguments or setup.
[Standalone Compute](../../compute/engine/sandbox.ts) selects an allowed,
online, capability-compatible, unmetered provider within resource limits.
The Docker template assumes its owner has checked availability. Provisioning
fails closed on daemon or image errors. Selection pins the route and image for
the lifetime of the binding. There is no automatic switch to another machine.

The embedding supplies one controller, command database, receipt database
and Direct adapter per Thread and Working Tree, with common PandoFS source
locks and durable state outside the checkout. The fourth argument to
`workspace` opts into Sandbox execution. Pi still owns approvals, tool
receipts, output pages and conversation history. The grant covers the
binding. Scope and revision checks run before dispatch. File tools and
refused requests start nothing. Read-only mode exposes no execution service.
Only the pilot opts into the Mac file helper. Its command profile uses
`sandbox-exec` and fixed inputs on a trusted Mac. It is a control for the
file and lifecycle contract, with no claim of VM isolation.

Compute creates a private instance at the first admitted execution. It
retains the command ID and output across machine generations. A command
uses the same opaque attachment until the receiver disappears or is retired.
Direct verifies both endpoints before launch. A completed process still
needs a verified file return, including after exit 7 and cancellation.
The controller records an outstanding writer before preparing input. A
conflict keeps the instance and journals available until `resume` selects
the current variants. Neither inspection nor resuming delivery starts a
command. Missing execution evidence requires investigation. Repeating an
unknown command with a fresh key could duplicate its effects.

A timer checks for idle instances while the controller runs. Explicit close
releases settled instances. Reopen the same databases after a controller
outage to reconcile ongoing work. There is no independent janitor during
an outage. Unknown launches and unresolved returns can retain resources.
The recovery guarantee covers acknowledged bytes. Losing the only copy
before verification can lose unacknowledged work. An instance change
creates a fresh receiving journal and a visible generation number. The
pilot compares the Projects catalogue before and after. It creates no
Project Placement or implicit Project checkpoint.

## Observations

One sequential Mac run with Node 26.12.1, first a generated fixture, then
a disposable `git archive` of Weave at `5b95ced4`. Each build used Node's
TypeScript stripping API on every Compute TypeScript file and syntax checked
the emitted canonical module, with no package installation or project code
execution. The fixture had one file and Weave had 76. The second command
verified the edited input and the previous ignored build output and private
home marker. The recovery command checked both markers had gone and the
acknowledged files survived. Times are milliseconds rounded to the nearest
integer. Each pair reads first run / second run. Phases overlap.

| Measurement | Fixture | Weave |
| --- | ---: | ---: |
| Open and acquire preinstalled control | 1 / 0 | 0 / 0 |
| PandoFS input through final verification | 425 / 404 | 1,907 / 987 |
| Input bytes reported by Direct | 730 / 632 | 27,335,155 / 632 |
| Directory claim to launch request | 567 / 543 | 2,058 / 1,137 |
| Launch request to supervisor receipt | 14 / 13 | 15 / 13 |
| TypeScript emit loop | 25 / 25 | 55 / 56 |
| Verified input to writer exit | 234 / 331 | 276 / 356 |
| PandoFS return | 225 / 200 | 751 / 721 |
| Entire build turn including approval | 1,429 / 1,444 | 3,490 / 2,642 |
| Completed edit to observation inside next command | 776 | 1,383 |
| Subsequent Agent read turn | 247 | 273 |
| Explicit idle sweep including private copy removal | 2 | 97 |
| New generation to launch request from claim | 568 | 2,131 |
| Entire recovery turn | 1,230 | 3,314 |

Warm dispatch and cached readiness were under the 250 ms and 3 s local
targets. **Edit visibility missed 500 ms in both cases.** This measurement
includes a fresh turn, deterministic approval, verification and a Node clock
read. It requires synchronized clocks across hosts. Reusing verified content
cut transfer to 632 bytes, but verification alone took 987 ms on Weave.
Profile verification and revision scans before designing a lazy filesystem.
These are single observations. They do not measure OCI preparation, a full
Rust build, incremental compiler speed or managed readiness.

The other tests drive the existing PTY input, resize and cancellation APIs,
isolate two Threads on one checkout, reject stale approvals and revoked access,
drop launch and return replies, interrupt polling, restart the controller during
a PTY and a conflicting return, remove a settled machine, and lose an Agent
receipt. The tests assert one side effect, preservation of a partial edit after
cancellation, and resolution by variant ID. They exercise a real idle timer
during a writer and after settlement. An independent Docker CLI fixture tests
argument construction, binary streaming, reattachment and refusal to remove a
container with the wrong network. It runs no Linux helper.

## Reproduce

Use a trusted checkout and a Mac with the dependencies in
[Compute](../../compute/README.md), [Projects](../../projects/README.md)
and [Direct](../../pandofs/direct/README.md). Use the pinned private PandoFS
source. Follow [build guidance](../agents/builds.md) before building any
missing executables. Use prebuilt binaries when the external build volume is
unavailable. Run from the repository root, with the required paths exported.

```sh
export WEAVE_PROJECTS_BINARY="$PWD/projects/target/release/weave-projects"
export COMPUTE_BINARY="$(command -v compute)"
export PANDOFS_ATTACH="$(command -v pandofs-attach)"
export DIRECT_MODULE="$PWD/pandofs/dist/direct/index.mjs"
test -x "$WEAVE_PROJECTS_BINARY" && test -x "$COMPUTE_BINARY" &&
  test -x "$PANDOFS_ATTACH" && test -f "$DIRECT_MODULE" || exit 1
unset SANDBOX_IMAGE
node --test durable/test/sandbox-zero.integration.ts
npm test --prefix compute
npm run typecheck --prefix durable
npm test --prefix durable
WEAVE_TEST_DISPATCHER="$(command -v weave)" npm run test:worker --prefix durable
```

The measured run used existing native binaries and bundled the Direct
TypeScript entry point separately with the matching sibling PandoFS checkout.
To reproduce that bundle without a Rust build, run this before the tests.

```sh
tmp=$(mktemp -d)
test "$(git -C ../pandofs rev-parse HEAD)" = 4803f8078c627e31f084166a0c05a96ed03095e6 || exit 1
export DIRECT_MODULE="$tmp/direct.mjs"
durable/node_modules/.bin/esbuild pandofs/direct/index.ts --bundle --platform=node --format=esm \
  --alias:@pandofs/contracts/continuous="$PWD/../pandofs/contracts/continuous.ts" \
  --alias:@pandofs/contracts/pending="$PWD/../pandofs/service/pending/index.ts" \
  --alias:@pandofs/contracts/hosted="$PWD/../pandofs/service/attachment/index.ts" \
  --outfile="$DIRECT_MODULE"
```

### Linux Docker

Both attempts to reach the shared Bazzite daemon timed out over SSH.
No image, container or volume was created there. The older synthetic Docker
replica remains separate. This pilot streams the existing protected
`compute-directory` protocol through Docker exec. The command runs as
23456 with a private home, no network or host mounts, and an offline package
environment. The verifier and detached Compute supervisor run outside that
account. The container has two CPUs, 2 GiB and a 256-process limit. The
prototype defaults to a three-minute command deadline. Validate the actual
image, user separation, PTY, writer barrier and cleanup live before adoption.

Use reviewed Linux amd64 builds of the two native programs. Build from a
four-file allowlist with the Dockerfile on stdin. Keep build context and
image ID file outside the checkout. Reuse only a clean prepared image.
Measure preparation separately from the test's acquire and dispatch clocks.

```sh
export DOCKER_CONTEXT=bazzite
docker --context bazzite info || exit 1
stage=$(mktemp -d)
mkdir "$stage/context"
cp "${LINUX_COMPUTE:?}" "$stage/context/compute"
cp "${LINUX_PANDOFS_ATTACH:?}" "$stage/context/pandofs-attach"
cp pandofs/direct/compute-directory compute/engine/docker/sandbox-control "$stage/context/"
time docker --context bazzite build --platform linux/amd64 --network none \
  --iidfile "$stage/image" -f - "$stage/context" < compute/engine/docker/Sandbox.Dockerfile || exit 1
export SANDBOX_IMAGE="$(cat "$stage/image")"
test -n "$SANDBOX_IMAGE" || exit 1
node --test durable/test/sandbox-zero.integration.ts
docker --context bazzite ps -a --filter label=dev.weave.sandbox --no-trunc
```

The Docker run adds a Cargo version check and an offline Rust smoke compile
to each build. Compare its Node emit loop separately. Inspect the JSON
diagnostics in command order (`history` is newest first). A failed test can
print a retained recovery directory. Keep it and its matching instance
until file returns have settled. Never remove other runs by prefix or label.
Cleanup checks the exact instance label, name, image, mounts, network and
container ID, then confirms absence. A positive lookup failure blocks release.

### Fly Sprites 2

No scoped fork permission and spend ceiling were established. No paid
resource was created. The 5 s managed target is unmeasured.
[Fly's disk lifecycle](https://docs.fly.io/sprites/sprites-2/disks) resets an
ephemeral fork to the original checkpoint on cold stop. The existing
[assigned Sprite runtime](../../compute/engine/sprites/runtime.ts) can cold
stop before capture. Reusing that sequence on an ephemeral fork could erase
the return. A managed pilot needs a clean prepared checkpoint, a private
fork per generation, and a proven writer barrier **inside the running fork**.
Verify and store a recoverable return outside the fork before allowing stop
or deletion. Use the same approval, transfer, PTY, failure and recovery cases
under a confirmed budget. Keep the assigned Computer path independent.

### Cloudflare Sandboxes follow-up

The [isolated Cloudflare pilot](../../cloud/sandbox/README.md) uses the
[native Linux API](https://developers.cloudflare.com/sandbox/get-started/).
The temporary Personal login had Containers write permission. Cloudflare
rejected application discovery with HTTP 401 and explicitly required
[Workers Paid](https://developers.cloudflare.com/containers/platform/pricing/).
The CLI deployment dry run passed. No Worker was deployed and no paid
instance was created.

Local workerd, SQLite Durable Objects, Pi Durable, Compute, Projects and
PandoFS Direct ran with a simulated container. Both the fixture and an
archive of `29da17ec` passed the two builds, read-back, release and
recreation checks. A separate test checked isolation across two slots,
grant enforcement, failed digest verification, duplicate suppression,
receipt retrieval and stale owner rejection.

The Weave run staged 27,404,573 bytes through Direct locally. The first
Worker request included 79 TypeScript files and used 526,267 bytes. The
second used 110 bytes and verified cached source content. The recovery
request sent 526,284 bytes to a fresh directory. This is a selective
workload transfer. The native verifier stayed on the Mac. Managed latency,
Linux isolation, remote cleanup and the 5 s readiness target remain
unverified.
