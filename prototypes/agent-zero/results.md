# Agent Zero run on t3-cloud · 23 December 2026

**Go for supervised use on a separate checkout. No-go for a daily-driver
switch.** Pi navigated a real project, wrote a focused fix with tests and
finished autonomously. Both agents missed the same important boundary.
Neither patch is suitable to ship. One comparison with shared tools cannot
establish parity with routine Codex or T3 use.

## Correctness

The evaluator used the original native verifier, ordinary test fixtures
and fresh copies of the starting tree. It combined each solution with the
withheld tests only after capture. The unmodified baseline and reference
implementation provide negative and positive controls.

| Suite | Original | Reference | Weave Pi | Codex |
| --- | ---: | ---: | ---: | ---: |
| Direct, including each agent's six new tests | 8/8 | 8/8 | 14/14 | 14/14 |
| Withheld negotiation faults | 7/8 | 8/8 | 6/8 | 6/8 |
| Withheld relay integration | 0/1 | 1/1 | 1/1 | 1/1 |
| Existing workspace integrations | 8/8 | 8/8 | 8/8 | 8/8 |
| Direct typecheck and Git whitespace check | Pass | Pass | Pass | Pass |

**Both agents recovered a lost initial response in the relay.** The test
dropped the first offer reply, required identical request bytes on the
next attempt, checked the returned files and exit code, then submitted
the same command key again and verified one launch. The original stopped
with exit 75. Both candidates and the reference observed the command's
expected exit 7. These results come from a local relay simulation.

The original failed the offline case because it made no retry. Both agents
made one extra offer and stopped. Both also passed changed contents,
changed ignore rules, revocation, malformed complete replies and explicit
refusals. The two remaining cases deserve different interpretations.

- **Partial reply.** Both candidates catch errors outside the response
  reader. A disconnect after one byte looks like a lost response there.
  Each sent a second offer where the reference stops. In an additional
  diagnostic, the peer returned a valid reply on the second offer. Both
  candidates advanced to `receive`. The reference issued only one offer.
  That is a real violation of the retry boundary. No duplicate write or
  command was observed.
- **Lost receive reply.** The simulated successful offer omits `base`,
  which the pinned attachment contract requires. Both agents rejected it
  before `receive`. Supplying only `base: q.base` in a copy of the fixture
  let both reach `receive` once and stop as required. That stricter check
  explains the failure. The published scores keep the untouched test.

For the unscored diagnostics, copy the grader's `heldout.test.ts` outside
the scored suite. Supply the missing base and run only the partial and
receive cases. Then make only the first partial offer return a prefix and
disconnect, with the second allowed through the existing successful offer
branch. Keep all assertions unchanged. Neither diagnostic edits a solution.

The next useful checks are a different protocol bug, a feature spanning
components and a long review with real context pressure. Track approval
effort with a person present. Prioritize a reviewable diff and clearer
remaining-budget feedback before expanding deployment.

## What ran

Two fresh runs started 772 ms apart on the same four-vCPU x86-64 Linux
computer. They received the [same report](task.md), Git tree, root guidance,
tool policy and limits. Both finished within budget. Neither needed an
answer, steering, an extension or a restart. The supervisor approved every
eligible mutation and command automatically in the two disposable projects.
An interactive user would have reviewed each of those decisions.

| Measure | Weave Pi | Codex |
| --- | ---: | ---: |
| End-to-end duration | 771.465 s | 621.823 s |
| Requests observed out of 60 | 49 reserved | 59 completed |
| Tools proposed | 73 | 58 |
| Tool results with errors | 3 | 1 |
| Patch decisions | 21 | 20 |
| Shell decisions | 14 | 11 |
| Human interventions | 0 | 0 |
| Uncached input tokens | 70,396 | 50,803 |
| Cached input tokens | 2,219,199 | 1,767,585 |
| Output tokens | 15,944 | 14,498 |
| Reasoning tokens within output | 9,373 | 8,311 |
| Total reported tokens | 2,305,539 | 1,832,886 |
| Files changed | 4 | 3 |
| Added / removed lines | 212 / 17 | 215 / 25 |

Pi took about 150 seconds longer and reported about 26% more tokens, most
of them cached input. Codex includes cached tokens in its input counter.
Its 59 completion events matched 59 usage updates. Pi reports cache reads
separately and reserves before transport. Neither reported cache writes.
Actual billing was unavailable. These are cumulative counts across repeated
context, with no evidence that either run exhausted its context window.
Pi AI's model catalog advertised 272,000 tokens and Codex reported 258,400.
Both used `gpt-6.3-astra` at `high`. The [protocol](README.md#protocol)
describes the two subscription paths, differences in metering and dynamic
tool configuration. Low-priority builds shared the machine. Timing from a
single pair has substantial uncertainty.

Both agents read the component map, build guide and direct adapter guide,
checked Git status and limited their changes to `pandofs/direct`. Each ran
a failing new test before the fix, then typechecked, tested and checked the
diff. Pi also tried a missing source path, had another red test during
development and updated the guide. Both new test sets exercise a lost
application receipt and check for duplicate work. Neither contestant
changed the supplied tools, created a commit or requested help. Both final
answers disclosed the offline test boundary.

## Durability and use outside the contest

In a separate, live Astra high Thread the service fixed a cents-allocation
error in a small Git checkout. The supplied regression failed before the
edit and passed afterwards. A Git index refresh invalidated the first
approval. The evaluator steered once after that refusal. Restarting the
service with a new approval pending preserved the request for a different
client. One decision won, a competing answer was rejected and retrying the
winning key returned the saved receipt. One patch took effect. The test
file stayed unchanged. The terminal disconnected during work and a later
Rex terminal Block replayed the result and usage, including eight reserved
requests. This was an interactive exercise, separate from the two timed runs.

The [service tests](../../durable/test/agent-service.test.ts) also check
cursor reattachment, queueing, denial, steering, cancellation and a SIGKILL
between a shell effect and its receipt. Recovery left exactly one marker
and reported an unknown outcome. The [model tests](../../durable/test/agent-account.test.ts)
force blocking compaction, charge it to the active turn and check failed
grant verification. These failure tests use controlled providers. The
ephemeral Codex comparison measured no restart behavior.

The project context follows Pi CLI 1.10.0's resource loader and Pi Roam
1.11.0's project-context and skill sections. The pilot limits discovery to
the selected checkout, sends skill metadata and reads matching bodies on
demand. Pi Durable 1.10.0 retains the conversation, tool waits, compaction
and recovery. No other coding runtime is installed in the service.

The installed client also reattached through a private Rex 1.1.0-preview.3
terminal after an upgrade. On a separate clone, a fixture provider exercised
the installed CLI, exact shell review, Git status, diff checks and five real
AG-UI tests without another subscription request. The released CLI and the
runner both consume the [same client](../../durable/agent/client.ts).
Terminal closure has no role in Thread ownership. This matches
[ADR 0053](../../docs/adr/0053-rex-and-portable-components.md).

## Capture evidence

The trial used the runner and service sources in `d494e719` and `3cd2f507`
respectively, alongside stock Codex CLI 0.179.0. Later pilot changes
handled slow startup, immediate terminal EOF and command scratch cleanup.
The [grader](grade) ran only after both hashes were verified.
Public evidence excludes model transcripts, operation arguments, logins,
test fixture data and solution patches.

| Value | Digest |
| --- | --- |
| Source tree (Git) | `e700290b961f8ae0f2f66e51aa6374489bceb427` |
| Trial service directory (Git tree) | `c8bfcbffaa9354f94925a5b330231d187f1791ff` |
| Trial runner directory (Git tree) | `f3c78a9fb0e2245e50da1643b4edd8d009a26597` |
| Prompt (SHA-256, trimmed) | `535e54f60f1c3b21d16e3e326f9d836fe8e5b8cb975300a855b6b0c757caf60b` |
| Project instructions (SHA-256) | `474b4cbb54b07a974dac9dddf0560cf1b8fe77fec90405b2c84b87fb77bdbab8` |
| Pi patch (SHA-256) | `345dcf8f0dc321da551bcfabf0f5759394db5cab46ae5482e9e374382bd82a8a` |
| Codex patch (SHA-256) | `bcdaef0cdbd8f888b467636c2ca0820ca1de7febeedd086ef1ee5dca7b89937c` |

## Implementation checks

On Linux x86-64 with Rust 1.95.0 and Node 26, `cargo test --locked` passed
461 tests and ignored two opt-in tests. The [native replay](../../durable/native/README.md#try-the-recovery-trace)
then passed separately against real events from both placements. Formatting,
Clippy on all targets, Durable type and generated-file checks and all seven
cloud model tests passed. No deployment or live cloud resource was required.

With the debug Compute Host and Dispatcher on their test paths, Node passed
258 tests and skipped ten optional Docker, pilot and preview cases. Worker
passed 15 of 15. Under concurrent builds one existing parked-deadline test
timed out. Thirty isolated restart timings and a full Node rerun restricted
to two CPUs passed without changing that test. The failure was not reproduced.
The pilot has no aarch64 verification from this run.

```bash
export WEAVE_TEST_COMPUTE_HOST="$PWD/target/debug/weave-compute-host"
export WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave"
export WEAVE_TEST_TRACE="$(mktemp -d)/events"
npm run typecheck --prefix durable
taskset -c 0,1 npm test --prefix durable
npm run test:worker --prefix durable
cargo test --locked -p weave-thread-protocol --test native -- --ignored
npm run build --prefix cloud
node --test durable/cloud/test/model.test.ts
```
