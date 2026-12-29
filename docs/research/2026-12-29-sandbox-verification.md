# WVE-381 · Sandbox Zero file verification profile

The [follow-up measurements](#persistent-docker-connection-and-git-follow-up)
below cover the persistent transport and reduced Git overhead. The initial
profile describes the earlier implementation.

A small warm edit moved **632 bytes in and 641 bytes back** through
PandoFS Direct. The local path still took 1.64 s across input and return.
On Bazzite it took 5.06 s. Start with repeated Git launches on the Mac and
the per-operation Docker transport on Linux. A lazy filesystem would leave
both costs in place.

## What the clocks include

We ran the [Agent continuity tests](../../durable/test/sandbox-zero.integration.ts)
with a generated fixture, then a clean archive of Weave at `fce2a86d`
(1,821 entries, 79 Compute TypeScript files). The Mac ran the same local
staging path as the [Cloudflare pilot](2026-12-28-sandbox-zero.md#live-cloudflare-sandboxes-29-december)
with a simulated Worker and container. No new cloud deployment. Docker ran
the protected Linux verifier on the actual Working Tree copy over the
Bazzite context. It also compiled a small Rust program offline. These
workloads isolate different costs and cannot rank providers.

The earlier 2,533 ms Cloudflare observation added two **receipt** fields.
Compute starts `readyMs` before preparing the directory and stops it after
the Sandbox checks the approved revision again. Direct's `returnMs`
covers planning, authorization, transfer, acknowledgement and checking the
result. Neither field measures hashing alone. These new runs use separate
clocks and a slightly newer archive. They cannot retroactively assign
every millisecond of the earlier observation.

The [test bundle](../../pandofs/direct/profile.mjs) wraps only Direct's
selection and peer imports and the system calls in selection. The
[hooks](../../pandofs/direct/profile-hooks.mjs) collect counts and elapsed
times inside each completed call. Both ends use the original native
verifiers. No file names, contents, grants or command IDs enter the profile
records. The initial claim, provisioning, approval, execution and Agent
read are outside the three Direct phases below.

## Warm checkout

Milliseconds rounded to the nearest integer. The Mac column shows the
median of three independent runs. The Bazzite column is one live run.
The first three rows are sequential. The remaining rows describe parts
of those phases and overlap them.

| Direct measurement | Mac staging | Mac to Bazzite |
| --- | ---: | ---: |
| Prepare input including delivery | 725 | 2,381 |
| Final check before launch | 146 | 474 |
| Capture and reconcile return | 764 | 2,203 |
| **Total across the three phases** | **1,635** | **5,058** |
| Selection, authorization and identity checks | 668 | 750 |
| Git subprocesses within those checks | 493 | 569 |
| Path resolution within those checks | 115 | 115 |
| File metadata within those checks | 30 | 30 |
| Input send and receive together | 258 | 618 |
| Protected ownership handover | — | 960 |
| Return send and receive together | 264 | 663 |

Local Direct totals were 1,634, 1,635 and 1,670 ms. The local warm
receipt totals were 1,764, 1,766 and 1,802 ms. The difference between
Compute readiness and Direct prepare plus verify was 135–138 ms. It
includes the surrounding revision check and bookkeeping. The uninstrumented
control returned 2,024 ms across the receipt clocks. Host load varied,
and some local runs overlapped other checks. Treat these as observations,
not an estimate of instrumentation overhead.

### Why a small edit still costs time

* Four explicit source selections and six path authorizations each
  re-enumerated the Git checkout. There were 49 Git subprocesses across
  prepare, verify and capture, plus two for claim. Selection issued
  18,256 realpath and 18,243 lstat calls. The timing includes the Git
  launch, the work and collection of its output.
* The [transfer](../../pandofs/direct/transfer.ts) approves the plan on
  creation, checks it again before negotiation and rechecks before sending.
  A corresponding return must respect edits and newly ignored paths.
  Test a narrower authorization check against the current plan. Never
  cache permission, checkout identity or ignore decisions across an
  asynchronous boundary without proof that they are still valid.
* The [Docker channel](../../compute/engine/docker/sandbox.ts) invokes
  Docker separately for offer, receive, handover and verify on input,
  then plan, send, acknowledgement and verify on return. Ten independent
  `docker --context bazzite exec -i <id> /usr/bin/true` calls in an isolated
  container took 283–338 ms each, median 295 ms. Eight times that median
  is 2.36 s of potential launch overhead. This is a control, not a measured
  saving. Try a persistent authenticated helper channel per generation,
  keeping the same operations, receipts, cancellation and access checks.
* Cold Linux input took 16,034 ms for the send/receive pair and 12,390 ms
  for handover. The pinned verifier walks the selected tree, checks
  ownership, changes owners with file sync where needed, then checks
  again. The profile cannot separate disk sync from individual tree walks.
  A focused native trace of that step would be useful before changing
  filesystem semantics.

### Mac Git launch control

Both `/usr/bin/git` and the executable reported by `/usr/bin/xcrun --find git`
reported Apple Git 2.54.0 (157). In 49 alternating pairs, the median
`--version` time was 7.44 ms via the system launcher and 3.68 ms directly.
With only the executable path changed in a temporary bundle, three more
archive runs still made 49 calls, but median Git time fell from 493 to
305 ms and median Direct time from 1,635 to 1,466 ms. Warm Agent turns
fell from 2,608 to 2,437 ms. The trial groups ran sequentially. This
supports testing an owner-verified executable path. It does not justify
using a checkout's PATH or skipping any of the checks. Production still
uses the fixed system launcher.

## Live Linux result

The shared Docker engine was reachable on 29 December. The Mac external
build volume was absent. We used the existing Linux amd64 Compute release
from a read-only cache mount and copied the installed Linux verifier. No
Cargo or Xcode build on the Mac. The initial image took 123 s to prepare.
The fixture passed but the archive's Rust component list made rustup try
to update its protected directory. The command exited 1 and its file
return applied. The [launcher](../../compute/engine/docker/sandbox-control)
now selects the image's sole installed toolchain. The corrected image
took 37 s with cached layers and used Rust 1.95.0 and Node 24.24.0.
Optional components absent from the image remain unavailable offline.

One successful run per case. Pairs show first and second build. All
durations are milliseconds. The first release was a forced idle sweep
after verified returns. The timer was also tested separately.

| Measurement | Fixture | Weave |
| --- | ---: | ---: |
| Acquire instance | 948 / 168 | 910 / 176 |
| Direct input bytes | 730 / 632 | 27,490,761 / 632 |
| Compute readiness receipt | 1,554 / 1,563 | 29,942 / 2,997 |
| Directory claim to launch request | 2,666 / 2,105 | 31,019 / 3,520 |
| Dispatch to supervisor receipt | 590 / 586 | 605 / 605 |
| Node emit loop | 50 / 49 | 191 / 224 |
| Return receipt | 1,293 / 1,394 | 2,281 / 2,198 |
| Full Agent build turn | 5,227 / 4,876 | 34,697 / 6,986 |
| Edit to next command observation | 2,583 | 3,988 |
| Subsequent file read | 282 | 313 |
| Release | 661 | 752 |
| New generation from claim to launch | 2,762 | 32,624 |
| Full recovery turn | 5,402 | 36,809 |

On Weave the 3,520 ms warm claim-to-launch interval exceeded 3 s even
though the narrower readiness receipt was 2,997 ms. Dispatch exceeded
250 ms and edit visibility exceeded 500 ms. Visibility uses both hosts'
clocks. The second command retained the private build state. Generation
2 lost that state, saw the acknowledged edit and result and returned
`continued`. Neither run changed the Projects catalogue.

All seven Docker integration cases passed across the two continuity
runs and five additional cases with the ordinary adapter. They covered
independent Threads, PTY reconnect and resize, cancellation with partial
output, nonzero exit, lost replies, a concurrent edit held in conflict
through controller restart, explicit recovery, grant restrictions and
an active writer surviving idle cleanup. The original side effect remained
single. No pilot container or image remained. The before and after Docker
image ID lists matched. Shared build caches were left alone.

## Persistent Docker connection and Git follow-up

We reran the [same workload](#reproduce) with the original 79 Compute
sources from `fce2a86d`. The comparison starts at `b0df49fe`. The updated
controller uses [one Docker connection](../../compute/engine/docker/sandbox.ts)
and [narrower Git checks](../../pandofs/direct/selection.ts). The Mac
staging path still uses the simulated Worker. No managed instance was
provisioned. Compare each path with its own baseline.

### What changed

* Compute opens a non-TTY Docker exec connection on the first verifier
  request for a generation. The [relay](../../compute/engine/docker/verifier.ts)
  carries length-prefixed [Compute channel packets](../../compute/adapters/channel.ts)
  with bounded data, acknowledgements and explicit completion. Each
  operation still launches the protected verifier with its own lock and
  timeout. An interrupted stream fails the operation. A later request can
  open a new connection. The transport never retries the interrupted
  request or launches a command. Existing receipt reconciliation and the
  single read-only offer retry remain in Direct.
* A normal warm build required eight verifier exec launches before and
  zero additional launches after. A Docker CLI counter observed one
  relay launch for the first two builds together and one more after
  recreation. Closing a controller drops its connection. Reopening a
  retained generation establishes a new one. Command dispatch and
  polling still use separate Docker exec calls.
* Direct still checks the current branch, Git selection and ignore rules.
  Authorization now checks file metadata for the negotiated names only.
  Full source selections still inspect every eligible path. A fresh
  plan already includes approval, so we avoid a second immediate check
  around a synchronous journal save. Resumed plans and the post-offer
  send still require authorization. No grant or file list is cached.
* On macOS, Direct asks the system launcher for Git once in a clean
  environment. It accepts the standard Xcode executable when it and the
  directories below /Applications are root-owned and not group- or
  world-writable. Other paths fall back to /usr/bin/git. On this archive
  Git calls fell from 49 to 36 and path resolutions from 18,256 to 7,316
  per warm prepare, verify and capture cycle, excluding claim.

### Rerun measurements

Milliseconds. Mac columns are medians of three runs each. The Linux
baseline is one fresh live run. The Linux update column is the median
of three live runs. Runs on the shared hosts sometimes overlapped other
checks. The first two updated Docker runs preceded a controller cleanup
change for interrupted streams. The final run and fault tests included
it. These are small samples and the two optimizations were measured
together. Each warm run transferred 632 bytes in and returned 641 bytes.

| Measurement | Mac before | Mac after | Docker before | Docker after |
| --- | ---: | ---: | ---: | ---: |
| Warm Direct total | 1,689 | 1,318 | 5,729 | 2,668 |
| Prepare | 750 | 563 | 2,380 | 1,535 |
| Final verification | 150 | 133 | 440 | 192 |
| Capture | 789 | 606 | 2,909 | 945 |
| Git within Direct | 495 | 237 | 560 | 247 |
| Claim to launch | 1,199 | 1,012 | 3,518 | 2,423 |
| Launch request to receipt | 281 | 304 | 640 | 523 |
| Edit visibility | 1,465 | 1,276 | 3,988 | 2,910 |
| Warm Agent turn | 2,649 | 2,206 | 7,715 | 4,562 |
| Cold Agent turn | 3,808 | 3,278 | 35,071 | 31,836 |
| First release | 14 | 14 | 924 | 778 |
| Recovery turn | 3,419 | 3,133 | 34,850 | 37,955 |

Each median was calculated independently. The Docker claim-to-launch
times were 2,423, 2,476 and 2,332 ms, all below the 3 s readiness target.
Dispatch and visibility missed 250 and 500 ms respectively. Docker
recovery took 31,960, 37,955 and 43,541 ms. Its median was slower than
the single baseline observation. The warm gain does not establish an
improvement in recovery.
The edit observation uses both machines' clocks. The Docker environment
still materializes the full source and hands it over on cold start and
recovery. To reduce warm latency further, measure command control and
polling over a persistent channel with the same receipt and writer
barriers. Keep authorization and journal checks in place.

### Repeat the comparison

Use the [five-file image recipe](2026-12-28-sandbox-zero.md#linux-docker)
with the updated controller. Older images lack the relay. Deploying the
new controller against an old image blocks input before command launch.
Use the four-file recipe at the baseline revision for that controller.
Keep the two builds and adapters separate. We used existing native
executables because the Mac external build volume was absent. Node
26.15.1 ran the controller. The Linux image used Node 24 and Rust 1.95.

Run the profiler instructions below separately at each revision. For
the exact input tree, use a private temporary Git wrapper only for the
integration process. The system Git executable used by Direct is independent
of this fixture wrapper.

```sh
mkdir -m 700 "$profile_dir/bin"
cat > "$profile_dir/bin/git" <<'SH'
#!/bin/sh
if [ "$*" = "archive HEAD" ]; then exec /usr/bin/git archive fce2a86d; fi
exec /usr/bin/git "$@"
SH
chmod 700 "$profile_dir/bin/git"
PATH="$profile_dir/bin:$PATH" node --test --test-reporter=spec \
  --test-name-pattern='Agent continuity' durable/test/sandbox-zero.integration.ts
```

The generated fixture ran before the archive. All seven Linux integration
cases passed, including the five remaining cases on the ordinary adapter.
All 32 Compute and 17 Direct tests passed. Both pilot images and all
test containers were removed. The Docker image ID inventory matched
the initial one. No production Worker, installed helper or named Computer
changed.

## Reproduce

Use the [pilot prerequisites](2026-12-28-sandbox-zero.md#reproduce) and
the Mac's prebuilt native binaries. Use Bash or Zsh from the repository
root. Each test uses `git archive HEAD` so a later commit changes the
fixture. To match the measured files, use the archived revision above
as input to the fixture and the corrected image launcher from `6fd4a9b8`.
The profiler refuses to overwrite an existing file.

```sh
set -eo pipefail
umask 077
unset PILOT_URL PILOT_KEY SANDBOX_IMAGE
export PANDOFS_SOURCE="$PWD/../pandofs"
test "$(git -C "$PANDOFS_SOURCE" rev-parse HEAD)" = 4803f8078c627e31f084166a0c05a96ed03095e6
profile_dir="$(mktemp -d)"
export DIRECT_MODULE="$profile_dir/profile.mjs"
node pandofs/direct/profile.mjs
for run in 1 2 3; do
  PILOT_URL=simulation node --test --test-reporter=spec --test-name-pattern='Agent continuity' \
    durable/test/sandbox-zero.integration.ts | tee "$profile_dir/mac-$run.log"
done
```

After each fixture, the archive emits four records per command in order
(claim, prepare, verify, capture), with one command each for the first
build, warm build and recovery. Inspect the three warm phases. This also
works for a log containing only the archive case.

```sh
sed -n 's/^direct-profile //p' "$profile_dir/mac-1.log" | jq -se '
  .[-7:-4] | select(map(.phase) == ["prepare","verify","capture"]) |
  {totalMs: map(.ms) | add, gitCalls: map(.metrics.git.n) | add,
   gitMs: map(.metrics.git.ms) | add, phases: .}'
```

Git and filesystem counters are nested in selection, authorization and
identity. The two final input checks run concurrently. A receive spans
the lazy sender, so never sum send and receive for that operation. The
measurements include process startup and transport. The hooks wrap the
local and connected peers used by this pilot. They do not time a general
hosted workspace or a resumed return.

For the original optional Git control, use the old adapter at `b0df49fe`.
The updated adapter resolves Git itself. Verify that the active Xcode path is
trusted and that the versions match. Substitute only the single quoted
Git path in the disposable bundle, set `DIRECT_MODULE` to the new file,
and repeat the simulation with separate logs.

```sh
actual_git="$(/usr/bin/xcrun --find git)"
test "$actual_git" = /Applications/Xcode.app/Contents/Developer/usr/bin/git
test "$("$actual_git" --version)" = "$(/usr/bin/git --version)"
test "$(grep -c '"/usr/bin/git"' "$profile_dir/profile.mjs")" = 1
sed "s|\"/usr/bin/git\"|\"$actual_git\"|" "$profile_dir/profile.mjs" > "$profile_dir/control.mjs"
export DIRECT_MODULE="$profile_dir/control.mjs"
```

For the live test, follow the [Docker image procedure](2026-12-28-sandbox-zero.md#linux-docker)
through setting `SANDBOX_IMAGE`. Supply a clean image with a single
installed Rust toolchain, no Project files and no package credentials.
The two continuity cases use the profile module. Use the ordinary Direct
bundle from the prerequisites for the five other tests.

```sh
export DOCKER_CONTEXT=bazzite
test -n "${SANDBOX_IMAGE:?}"
unset PILOT_URL PILOT_KEY
DIRECT_MODULE="$profile_dir/profile.mjs" node --test --test-reporter=spec \
  --test-name-pattern='Agent continuity' durable/test/sandbox-zero.integration.ts |
  tee "$profile_dir/docker.log"
DIRECT_MODULE="${ORDINARY_DIRECT_MODULE:?}" node --test --test-skip-pattern='Agent continuity' \
  durable/test/sandbox-zero.integration.ts
docker --context bazzite ps -a --filter "ancestor=$SANDBOX_IMAGE"
```

Check any retained returns before teardown. Remove only the disposable
image you built, profiling bundles and logs. Keep the installed helpers
and shared caches intact.
