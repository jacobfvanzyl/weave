# WVE-381 · PandoFS ownership handover in Sandbox Zero

The [sibling grouping results](#grouping-sibling-checks) below follow the
initial profile. The reproduction steps support both revisions.

**Warm edits spend most of the handover checking paths.** The verifier
visited 1,823 files and 226 directories three times. Just one entry
needed a new owner. Checking containment and reopening parents took
405.6 ms together. The median share of handover was 55%. Syncing that
one entry took 6 ms. The actual ownership syscall took less than 0.1 ms.

**Fresh checkouts spend most of the handover waiting for durable writes.**
On first use the verifier changed 2,048 owners and synced every changed
entry. Those syncs accounted for 95% of handover time. On recreation
it changed 2,050 owners and spent 94% on sync. The incoming transfer
and installation also take substantial time before handover starts.

## Live Bazzite measurements

One generated fixture preceded three sequential Agent continuity runs
over the same Weave archive at `fce2a86d`. We kept the [previous pilot](2026-12-29-sandbox-verification.md#command-dispatch-polling-and-terminal-control)
at `4883a58e` for comparability, including its pre-migration launcher and
persistent connection. The timed verifier uses the same PandoFS source
pin, rebuilt with instrumentation. The later Rust launcher is outside
this comparison. The Sandbox had two CPUs, 2 GiB RAM, Docker overlayfs,
no network and no host mounts. All three runs applied the 632-byte warm
input and 641-byte return and continued on a new instance.

Times and percentages are independent medians across three runs. We
computed each percentage within a run first. Times are in milliseconds. The
rows overlap as described [below](#what-was-timed). Only the top row
includes the entire Direct preparation step.

| Measurement | Fresh | Warm | Recreated |
| --- | ---: | ---: | ---: |
| Prepare input | 42,275 | 1,587 | 41,963 |
| Receive input, including transfer | 23,603.1 | 418.6 | 24,938.8 |
| Handover through peer | 17,887.3 | 800.8 | 16,909.8 |
| **Native handover** | 17,853.1 | 762 | 16,874.6 |
| Both content scans | 211.4 | 216.8 | 224 |
| All three walks | 17,597.6 | 510.6 | 16,614.4 |
| Journal saves | 39.5 | 38.7 | 38.8 |
| Inside walks · check containment | 346.9 | 311 | 355.1 |
| Inside walks · reopen parents | 100.3 | 94.6 | 104.3 |
| Inside walks · open marked files | 46.8 | 43.8 | 49.5 |
| Inside walks · change owner | 27.6 | <0.1 | 30.6 |
| Inside walks · sync changed entries | 16,996.9 | 6 | 15,981.3 |

The three warm walks spent 164.2 ms checking eligibility, 173.2 ms
applying changes and 173 ms verifying ownership. They made
11,616 containment calls and 6,825 parent opens. Two full scans took
another 216.8 ms. Only 37 ms of the caller's handover time fell
outside the native function.

The warm handover through the peer accounted for 50% of input
preparation. Median edit visibility was 2,675 ms, measured across
two hosts. Even eliminating the whole handover would leave preparation
alone over the 500 ms edit target. The remaining receive, selection,
authorization, claim and final verification steps still matter.

### Native handover variation on the shared host

| Milliseconds | Run 1 | Run 2 | Run 3 |
| --- | ---: | ---: | ---: |
| Fresh | 12,342.5 | 19,410.5 | 17,853.1 |
| Warm | 797.7 | 762 | 735.5 |
| Recreated | 17,951.9 | 15,073.8 | 16,874.6 |

Fresh sync time ranged from 11.4 to 18.6 seconds. The median warm
Agent turn took 4,324 ms, including 71 ms to dispatch. The 2,454 ms
from claim to launch includes the preparation above.

## Effect of depth and instrumentation

The [Linux fixture](../../pandofs/direct/isolated-linux.py) added 512
64-byte files under one shared branch, first at depth one and then at
depth six. Two original fixture files remained in both cases. After the
initial handover and **before any command ran**, we repeated the same
settled operation with no files to change. Ten pairs per depth alternated
which binary ran first. Each pair had to return the same proof after
removing the diagnostics. Neither repeat issued a chown or synced a
changed entry. The normal command still ran as UID 23456, exited 7,
returned its edits, then reused the checkout.

| Median ms | One level | Six levels |
| --- | ---: | ---: |
| Unmodified helper through wrapper | 249.6 | 364.9 |
| Profiled helper through wrapper | 252.1 | 376.3 |
| Native handover inside profiled helper | 197.6 | 348.8 |
| Containment within walks | 74.8 | 207.4 |
| Parent opens within walks | 16.6 | 57.4 |

The raw wrapper times include process startup and journal activity. The
unmodified helper also got slower with depth. On the two fixtures the
profiled median was 1% and 3% higher respectively. Load on the shared
hosts varied and the depth groups ran sequentially. These are controls
for measurement cost and sensitivity to depth, not correction factors
for the Agent results.

## What to try next

1. **Warm edit.** Prototype grouping sibling checks around an open
   directory descriptor. Measure how often the same parent chain is
   reopened. Require equivalent protection against concurrent renames,
   replaced ancestors, hard links and symlinks before using any result.
   Keep both content scans, crash recovery and final ownership validation.
   A descriptor alone cannot prove that a parent still belongs to the
   checkout. The measured path time is an upper bound on possible savings.
2. **Fresh or recreated Sandbox.** Investigate assigning the final owner
   when installing incoming entries, before their existing durable sync.
   This requires a proof that the command account cannot see or modify a
   partially installed tree and that a crash still resumes safely. Keep
   the existing per-entry sync until that is demonstrated. Re-measure
   receive and handover together so moving work between them does not
   appear to save time.

All pilot containers and the tagged image were removed. No optimization
or filesystem policy change was applied. All 17 Direct
tests passed. All 12 pinned native attachment tests passed as a non-root
user against the instrumented release library, including rejection of
wrong pins, unsafe links and interrupted transfers. The offline Cargo
cache lacked an unrelated dev dependency, so we built that test source
directly with rustc against the release artifacts. The original Linux
fixture and both depth variants passed.
## Grouping sibling checks

[PandoFS d15d392](https://github.com/jacobfvanzyl/pandofs/commit/d15d3920f479ef34f411cb56c2abc9ad484c6a71)
groups selected files by parent within each ownership walk. This handles
sibling names separated by a subtree in lexical order. Each group uses
one open parent at a time. The verifier checks the directory identity
and containment on entry and exit and again before and after any chown.
It checks every marked file, including its binding before a mutation.
The supervisor must still exclude concurrent writers. Both content scans,
all three walks, per-entry syncs and the journal barriers remain in place.

### Warm Weave comparison

Before and after are independent medians of three live runs each. Both
series used the Mac controller, Bazzite Docker, the same historical
launcher, the same archive and a profiled Linux verifier. Time rows are
milliseconds. Counts cover all three walks. The phase times overlap.

| Measurement | Before | Grouped |
| --- | ---: | ---: |
| Containment calls | 11,616 | 2,618 |
| Parent opens | 6,825 | 2,618 |
| Parent opens and containment, ms | 405.6 | 108.3 |
| All three walks | 510.6 | 192.2 |
| Both content scans | 216.8 | 258.2 |
| **Native handover** | **762.0** | **484.4** |
| Handover through peer | 800.8 | 517.1 |
| Prepare input | 1,587 | 1,287 |
| Claim to launch | 2,454 | 2,150 |
| Dispatch | 71 | 79 |
| Edit visibility | 2,675 | 2,376 |
| Warm Agent turn | 4,324 | 4,120 |

Warm native handover took 551.9, 401.3 and 484.4 ms. The walks still
checked 1,823 files and 226 directories on every pass. Each warm edit
sent 632 bytes, returned 641 bytes and needed one ownership sync. All
three runs recovered the acknowledged changes after release. The new
median cold build took 32,571 ms and recovery took 31,380 ms.

Cold native handover took 12,095 ms, of which 11,312 ms went to 2,048
syncs. Recreation took 12,149 ms with 11,499 ms in 2,050 syncs. Sync
times varied widely on this shared host. Grouping did not change the
sync count, so the cold improvement cannot be attributed to grouping.
For warm edits, the two scans now take longer than the combined ownership
walks. The 500 ms target measures the entire edit-to-command interval.

### Paired depth controls

Each trial ran the old verifier, the grouped verifier and the grouped
profile build on the same settled checkout, reversing the order on
alternate trials. Each proof matched exactly after removing diagnostic
fields. These are fresh measurements of the original and new binaries
together. They use ten trials per depth and include wrapper startup.

| Median ms | Old | Grouped | Grouped with clocks |
| --- | ---: | ---: | ---: |
| One level | 121.5 | 75.9 | 74.0 |
| Six levels | 297.3 | 77.8 | 85.1 |

For the extra baseline column, first build the original release from
`4803f807` in the disposable builder. Save it as
`/usr/local/libexec/pandofs-attach-baseline` and make a matching
`compute-directory-baseline` with the same substitution as the control
wrapper below. Set `HANDOVER_BASELINE=1` for the two depth runs.
The standard control wrapper should use the uninstrumented grouped
release. No pilot binaries were installed on the host.

### Verification

35 native unit tests and 12 attachment tests passed on Linux, including
a moved ancestor with a still-open descriptor, file substitution,
symlinks, hard links and siblings interleaved with nested paths. We also
ran the ownership test with a real UID change. The temporary offline
test manifest omitted the unused HTTP test server dependency. The release
builds used the unchanged locked manifest. Both Weave Cargo projects
passed locked checks with the new pin. The 17 Direct tests used the
existing Mac verifier. A separate initial and reused checkout test ran
the uninstrumented grouped release with the Rust wrapper from
`weave-sandbox:wve382-b7a22184` in a disposable container. The Rust
controller running on Bazzite is a different benchmark. All temporary
containers and the pilot image were removed.

## What was timed

The [measurement patch](../../pandofs/direct/profile-handover.patch) adds
monotonic clocks to a disposable copy of PandoFS at the matching revision. It puts counts and nanoseconds
in a diagnostic field on the handover reply. The [Direct profiler](../../pandofs/direct/profile-hooks.mjs)
accepts only known counter names and nonnegative integer pairs. It reports
milliseconds rounded to tenths. The clocks are absent from the production verifier and wire contract. Never ship the diagnostic
binary or image.

* `right.handover` starts at the peer call and ends when the result returns.
  It includes transport, helper startup, opening and checking pair state,
  the native function and the response.
* `handover.total` covers the native function from entry through the
  ownership proof. It excludes serializing the diagnostic and returning
  it. Subtracting it from the peer time does not isolate network latency.
* `before` and `after` scan the work tree. `check`, `change` and `verify` are
  three disjoint walks over the selected paths. `save` records the pending
  handover before mutation and clears it after verification. `audit` checks
  displaced entries. `observe` builds the final result.
* Within walks, `parent` reopens parent paths, `contains` follows ancestors
  to prove the directory still belongs to this root, and `open` reopens
  a marked file. `file` and `dir` time the owner checks, including any
  `chown` and `sync`. Never add these nested clocks to the walk totals.
  `sync` counts only the ownership changes followed by `File::sync_all`.
  Journal sync and earlier file installation are outside this counter.

## Reproduce on an isolated Linux builder

For the initial profile use the recipe and patch at Weave `400e9891`
with PandoFS `4803f807`. The following recipe uses sibling grouping.

From the Weave root, use a disposable Linux amd64 container with Rust,
Python 3 for the historical harness, Git and a populated public crate
cache. Use only an existing read-only registry cache on the shared host.
This example uses the Bazzite volumes from the [Linux build guide](../agents/builds.md).
The experiment used rustc 1.100.0 for **both** verifiers. The Sandbox
workload itself used Rust 1.95.0 and Node 24.24.0. The Mac external
build volume was absent, so all native compilation ran on Linux.

```sh
set -eo pipefail
umask 077
export DOCKER_CONTEXT=bazzite
stage=$(mktemp -d)
builder="wve381-handover-$(openssl rand -hex 6)"
pin=d15d3920f479ef34f411cb56c2abc9ad484c6a71
mkdir "$stage/source"
git -C ../pandofs archive "$pin" Cargo.toml Cargo.lock src | tar xf - -C "$stage/source"
git show 4883a58e:pandofs/direct/compute-directory > "$stage/compute-directory"
docker --context bazzite volume inspect weave-linux-cargo >/dev/null
docker --context bazzite run -d --name "$builder" --pull never --network none \
  --cpus 4 --memory 4g --pids-limit 200 -w /work -e CARGO_TARGET_DIR=/work/target \
  --mount type=volume,src=weave-linux-cargo,dst=/reg,readonly,volume-nocopy rust:1 sleep 2400
docker --context bazzite cp "$stage/source" "$builder:/work/pandofs"
docker --context bazzite cp "$stage/compute-directory" "$builder:/work/compute-directory"
docker --context bazzite cp pandofs/direct/isolated-linux.py "$builder:/work/pilot.py"
docker --context bazzite exec "$builder" sh -ec '
  mkdir -p /usr/local/cargo/registry
  cp -r /reg/index /reg/cache /usr/local/cargo/registry/
  cargo build --release --locked --offline -j4 --manifest-path pandofs/Cargo.toml --bin pandofs-attach
  install -m700 target/release/pandofs-attach /usr/local/libexec/pandofs-attach-control'
(cd "$stage/source" && git apply -) < pandofs/direct/profile-handover.patch
file=src/private_replica/attachment/ownership.rs
docker --context bazzite cp "$stage/source/$file" "$builder:/work/pandofs/$file"
docker --context bazzite exec "$builder" sh -ec '
  cargo build --release --locked --offline -j4 --manifest-path pandofs/Cargo.toml --bin pandofs-attach
  install -m700 target/release/pandofs-attach /usr/local/libexec/pandofs-attach
  install -m700 compute-directory /usr/local/libexec/compute-directory
  cd /usr/local/libexec
  sed "s@/libexec/pandofs-attach@/libexec/pandofs-attach-control@" compute-directory >compute-directory-control
  chmod 700 compute-directory-control
  export COMPUTE_TEST_IMAGE=1
  python3 /work/pilot.py
  for depth in 1 6; do HANDOVER_PROFILE_DEPTH=$depth python3 /work/pilot.py; done' | tee "$stage/depth.log"
docker --context bazzite exec "$builder" cat /work/target/release/pandofs-attach > "$stage/profile-attach"
chmod 700 "$stage/profile-attach"
docker --context bazzite rm -f "$builder"
```

### Agent runs

Use the [previous checkout procedure](2026-12-29-sandbox-verification.md#repeating-this-run)
with the controller and Docker build recipe from `4883a58e`. Use the
[archive wrapper](2026-12-29-sandbox-verification.md#repeat-the-comparison)
for `fce2a86d`. Set `LINUX_PANDOFS_ATTACH` to the absolute path of
`$stage/profile-attach` when building the image. Keep the original Mac
helper as `PANDOFS_ATTACH`. Generate a fresh `DIRECT_MODULE` with
`node pandofs/direct/profile.mjs` from the **current** checkout so the
nested clocks are recognized. Use the same prebuilt Projects and Compute
binaries as the last run. Run the fixture once and the archive three times
in sequence. The first, second and third prepare records correspond to
cold, warm and recovery.

```sh
sed -n 's/^direct-profile //p' "$profile_dir/archive-1.log" | jq -s '
  map(select(.phase == "prepare")) | .[] |
  {prepare: .ms, peer: .metrics["right.handover"],
   native: (.metrics | with_entries(select(.key | startswith("handover."))))}'
```

After verifying that all returns settled, check the exact pilot image for
remaining containers and remove only the temporary image, copies and logs.
