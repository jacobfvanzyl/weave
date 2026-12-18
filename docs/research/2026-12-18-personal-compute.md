# Personal Weave on Cloudflare, Fly Sprites and the Mac

WVE-345 and WVE-326, 18 December 2026. Times below are UTC. The first
section describes the **live Personal installation**. The [earlier
tests](#earlier-isolated-runs) used a local service and separate machines.
All test files were synthetic. The [incremental Working Tree
measurements](2026-12-18-incremental-working-trees.md) cover the later
project import and reusable Sprite deployment.

## Live installation

Weave [`7f806ddd`](https://github.com/jacobfvanzyl/weave/commit/7f806dddd0fc04b30f9b1e0254f2b46f75d2e445)
uses [PandoFS `7219cdc`](https://github.com/jacobfvanzyl/pandofs/tree/7219cdc12effcc300cd19a34932244b3d9b95f23).
The Personal account ending in `e479` served 100% of Worker traffic on
version `22998172-4541-4574-b5d5-cc128858c103` at final readback. The
signed MacBook and iPad clients were connected. The Mac CLI shared the
app's device identity. Cloudflare ran the Dispatcher and Pi Durable,
held the scoped Computer grant and served the private R2 Working Tree.
Commands went to Fly. No Host was involved.

- The dedicated Pi Sign in with ChatGPT grant passed its plan check
  (15 input tokens, 7 output). Inference was enabled. There is no
  pay-as-you-go key or fallback. A separate native Thread used three
  subscription requests across the exercise. Its approved `weave_edit`
  produced exactly `WEAVE_SAVED` followed by LF at revision 7. A second
  connection answered the approval. Replaying on the Mac showed one tool
  execution and the same events. Closing the test Thread and removing
  only its test file left revision 8.
- The earlier, incorrect installation was disabled. Its new authorization
  was revoked and its two pairings removed. The prior sealed Codex grant
  was left alone.
- The single private R2 bucket had no public development URL or custom
  domain. PandoFS uses the private service profile. The service and
  bucket administrators can read file contents. Application-level
  encryption is deferred to WVE-328.

### Linux build, nonzero exit and Mac recovery

On a disposable Sprite the paired Mac submitted revision 2 with a 684-byte
Python source file. Linux x86-64 ran the five cases as an unprivileged
user, saved the log and a zipapp, then deliberately exited 7. The Process
reported failure **and** published revision 3. Local-only entries stayed
out. Weave confirmed publication before deleting the machine. Fly confirmed
absence and the owner revoked the scoped child. Provisioning took 19.177 s.
From approval it took 12.291 s to start and 27.128 s through publication.

The independent Rust reader restored all three files from a 16-object R2
copy. The Mac rebuilt the program and passed all five cases. A new export
after revision 14 restored exactly the same revision 3 tree. Both the
restored Linux zipapp and a fresh Mac build from the restored source
passed the same five cases on the Mac. The hashes below identify the
approved source and Linux artifact. Package timestamps can differ.

| Item | SHA-256 or PandoFS revision ID |
| --- | --- |
| Revision 2 | `78f423dfa4eda23b312f979f1df4b76d45bbeb109529579ab678d9aa113b61db` |
| Revision 3 | `556b70017e5b2ea9cadffa1b5308b665a5a742a3d56420f45e05fd24e7dabc84` |
| Source | `e9b3d8701720c68e26fc87b96c7ffb1bc841a4137d3242faa67360f80fc11ef7` |
| Linux zipapp (804 bytes) | `0da61e3c2d753a8f7509daf55da40035f26c248e65ab0ca1c0ffce4db82c4b2a` |

### Five launches on one shared Sprite

Fly confirmed one private Sprite with 1 vCPU, 1 GiB RAM, a 10 GiB disk,
a 60-second idle setting and a **$5 monthly spend limit**. Weave stopped
it after each launch. The Worker can read, execute, start and stop that
machine only. The owner rotated the grant after the second command,
confirmed the replacement and revoked its predecessor. The replacement
expires 18 December 2027 at 12:03:01 UTC. The [owner procedure](../../cloud/README.md#owner-setup-and-renewal)
requires an idle Computer. Everyday launches need neither the Mac nor
an organization token.

| Approved Process | Tree revision | Start (s) | Completion (s) |
| --- | --- | ---: | ---: |
| Save a file and create local-only paths | 8 → 9 | 12.518 | 31.670 |
| Check cleanup, read and append | 9 → 10 | 10.996 | 29.830 |
| Reattach to an interactive Bash Terminal | 10 → 11 | 11.976 | 33.260 |
| Check Bash prompt | 12 → 13 | 12.522 | 34.272 |
| Verify corrected prompt | 13 → 14 | 12.099 | 32.245 |

Times start at approval. Completion includes command time, collection,
publication, cleanup and stop. The second command confirmed that the
prior home, checkout, `.env` and read-only cache were absent. It saw the
published bytes. The first Terminal kept its TTY after the launching client
disconnected and accepted input on reattach. An exact removal of the
test file produced revision 12. The last Terminal printed `weave $ `
under UID 23456. All five Processes exited zero.

An independent reader restored the empty revision 14 from a 48-object
archive and verified the exact earlier Pi edit and two-line Sprite file
at revisions 7 and 10. The final tree verification and signed listing
agreed. No test files were left at the head. The [recovery instructions](../../cloud/README.md)
cover retained work, conflicts and lost replies.

One Process can hold the checkout at a time. It publishes on exit.
The initial snapshot checkout accepted 64 files and 1 MiB total, with
256 KiB per file. WVE-348 replaced it on the reusable Computer.
The shared machine is one trust domain. Files written
outside the managed home and working directory can persist. The Mac
rebuild used the offline copy. Managed Mac and homelab placement and an
iPad-only launch with both machines powered off were not exercised here.

### Regression coverage

The final cloud suite passed 55 tests, including cleanup retry bounds,
lost replies, cross-device decisions, restarts and replay. The native
suite passed 191 tests with ten opt-in cases skipped. The Worker suite
with the real Dispatcher passed 15 tests. Type checking and the generated
contract checks passed. The live commands above used the signed Process
API. Only the file exercise used a live model for a tool call.

### Live usage and cost

These are [Fly usage measurements](https://docs.fly.io/sprites/api/2026-12-01/usage/read-sprite-usage)
and [list-price calculations](https://docs.fly.io/sprites/sprites-2/overview).
The two rows are separate machines with completed, nonoverlapping meter
windows. They exclude the earlier isolated tests.

| Sprite (UTC) | CPU s | Reserved RAM byte-s | Hot byte-s | Writes / attempts | Estimated USD |
| --- | ---: | ---: | ---: | ---: | ---: |
| Disposable, 11:30–11:33 | 2.691677 | 1,784,176,640 | 1,913,918 | 100 / 141 | 0.000540–0.000745 |
| Shared, 11:59–12:11 | 15.244599 | 10,607,808,512 | 491,793,987 | 586 / 970 | 0.003158–0.005078 |

The disposable Sprite reported 684,629 / 513,517 storage bytes in / out
and 10,688 / 2,436 network bytes in / out. The reusable Sprite reported
7,641,157 / 25,276,244 storage bytes and 51,702 / 1,538 network bytes.
Both reports showed zero cold byte-seconds for these short windows.
The first estimate uses reported writes, the second charges every storage
attempt as a write to allow for listings. Reserved RAM is a proxy.
Neither includes network charges, credits, tax or future storage.
The provider reported zero **whole cents** against the reusable limit
at readback. The counters above show real usage. There was no invoice.
[Fly checks the limit](https://docs.fly.io/sprites/sprites-2/spend-limits)
roughly every five minutes and can overshoot. Cold storage (about
$0.02/GiB-month) and storage egress fall outside the limit.

Cloudflare SQL for 11:25:00 through 12:10:59 included the five live
Worker versions, pairing, devices, diagnostics, approval, recovery and
idle traffic. Correction on 18 December during WVE-348. The original query
weighted sampled events twice. [Cloudflare SQL](https://developers.cloudflare.com/api/sql/methods/datasets/)
weights `count(*)` and `sum(cpuTimeUs)` automatically. Rerunning the
same UTC window gave the following estimates.

| Source | Estimated events | Estimated CPU ms |
| --- | ---: | ---: |
| Worker invocations | 1,001 | 667.843 |
| Durable Object invocations | 5,212 | 5,544.161 |
| R2 successes for this bucket | 1,233 | — |
| R2 compatibility probes returning 404 | 480 | — |

Every sampled R2 user error was a request for one of two intentionally
absent format markers (`pandofs.dev` or `pfs-current-v1`). The storage
series still showed zero objects despite the verified export.
[Worker requests and invocation CPU](https://developers.cloudflare.com/workers/platform/pricing/)
alone give about **$0.000314** at marginal list rates before allowances.
The SQL datasets did not establish [Object](https://developers.cloudflare.com/durable-objects/platform/pricing/)
active time, SQLite rows, billable WebSocket traffic or [R2](https://developers.cloudflare.com/r2/pricing/)
operation classes. There is no measured total bill for this window.

## Earlier isolated runs

At Weave `afc1b213` the initial subscription route returned HTTP 403 and
the initial R2 request returned 10042. These measurements predate the
Personal deployment above.

The file and compute runs used the production Worker bundle in local
workerd with SQLite, local R2, two signed test clients and **real Fly
Sprites**. The harness permitted only the scoped Fly API calls. All files
were synthetic. Neither the homelab nor another Host provided compute.
The Mac ran the service for these tests. A physical iPad starting a Sprite
while both machines are offline remains a separate check.

### Linux to Mac

1. A client wrote a 703-byte Python program to `project/__main__.py` in
   revision 2. It proposed a Process. After a Worker restart the second
   client approved the original plan. The command checked its UID, the
   no-new-privileges flag and the approved source hash.
2. Linux x86-64 passed five cases covering empty input, line endings,
   spaces and UTF-8. It wrote the platform, results and approved revision
   under `reports/`. The Computer stopped, restarted only for collection
   and stopped again. Revision 3 was visible before DELETE. A subsequent
   lookup returned 404.
3. A client checked all four files. Replaying the approval after a restart
   returned the same logs. The harness counted one launch. The Rust reader
   restored the 16-object archive twice, at head and at the approved revision.
   Neither contained the build cache.
4. On macOS arm64 the harness compared the restored bytes with the fixture
   before building the approved revision with `/usr/bin/python3 -IS -m zipapp`.
   The 823-byte application passed the same five tests and processed a
   separate UTF-8 input. Packaging and local checks took 241 ms. This used
   the offline reader directly. Managed Mac placement remains untested.

| Evidence | SHA-256 or PandoFS revision ID |
| --- | --- |
| Original and restored source | `dc3a40c6dbcc79917524e7a370e25c6cefcd576d01b3733cf7459ee833ba030f` |
| Approved revision 2 | `daad015e4086c091a5b44a8761bb354c39b8fdd7aff1a7ac915c5b2cba41c17a` |
| Published revision 3 | `fec03b48fee2a2dd66cab0b0ad2a20ce696a3274a57e1d0bcdf2b602c85d41a7` |
| Mac build for this run | `99171238a91ffb1f381c2edbc413f45c67456ffb0aade7d7680acc501561901b` |

### Failure cases and timing

Elapsed seconds from each harness start include local setup, network and
owner CLI time. Each row used a fresh Computer. The last column includes
an independent Fly absence check and child revocation.

| Case | Grant ready | Running | Result with publication | Cleanup confirmed |
| --- | ---: | ---: | ---: | ---: |
| Nonzero exit | 14.8 | 25.7 | 39.1 | 47.9 |
| Cancellation and conflict | 17.6 | 26.2 | 40.6 | 54.2 |
| Interactive Terminal | 15.6 | 25.0 | 44.3 | 55.7 |
| Linux tests and Mac rebuild | 16.4 | 24.6 | 37.5 | 47.1 |

- Exit 7 kept both regular files and the executable bit. A delayed write
  from a descendant, a local `.env` and a build cache were absent.
- The second client edited the input during execution. Cancellation left
  the stopped disk intact on conflict. After restart the owner exported
  the stopped copy and confirmed a separate recovery folder. Revision 4
  kept both inputs and the test output. The Process remained cancelled.
- A Terminal retained its variable with no viewer. The second client set
  89 columns and 26 rows, checked the size and saved the variable. Only
  one shell started. The Rust reader restored the result.
- Local provider tests separately cover dropped replies and failed scans.
  After two failed collections a fresh owner ticket permits one more scan.
- All 15 test machines were confirmed absent. Two early probes rejected an
  unexpected child ID format before recording it. Revocation of those two
  grants could not be confirmed. Each was scoped to its deleted machine
  for two hours. The owner tool now records the compound child ID and
  rejects bare root IDs.

### Usage and cost

These are **list-price estimates**. No provider invoice was available.
They omit account allowances, credits, taxes and rounding.

The 15 final [Fly usage reports](https://docs.fly.io/sprites/api/2026-12-01/usage/read-sprite-usage)
include probes, interrupted tests and cleanup. Check `partial: false`
after deletion and count each minute once. Totals were 13.846794 CPU
seconds, 13,352,407,040 reserved memory byte-seconds, 16,058,194 hot
storage byte-seconds, zero reported cold byte-seconds, 759 writes and
1,155 storage requests overall. Storage ingress was 4,531,870 bytes and
egress was 8,805,028 bytes. Network egress was 3,323 bytes.

At [Fly's prices](https://docs.fly.io/sprites/sprites-2/overview) CPU,
memory and hot storage contribute about $0.000229. Reserved memory is a
proxy for actual use. Adding writes gives **$0.00402**. Pricing every
storage attempt as a write to allow for listings gives **$0.00600**.
Both omit network fees. The per-Sprite spend setting can lag and excludes
cold storage. No standing grant was funded at that stage.

For the earlier `weave` Worker, the UTC window was 08:00 inclusive to 10:10
exclusive. It includes sign-in, pairing, diagnostics and idle time.
The [Worker](https://developers.cloudflare.com/workers/platform/pricing/)
SQL results covered 201 requests and 141.206 ms of invocation CPU.
The sum of per-minute GraphQL periodic counters for the three namespaces
matched a separate aggregate. The [Object rates](https://developers.cloudflare.com/durable-objects/platform/pricing/)
use 0.128 GB per active second.

| Meter | Observation | Estimated USD |
| --- | ---: | ---: |
| Worker requests and invocation CPU | 201 and 141.206 ms | 0.000063 |
| Object active time | 990.442953 seconds, 126.776698 GB-s | 0.001585 |
| SQLite reads | 4,669 rows | 0.000005 |
| SQLite writes | 664 rows | 0.000664 |
| Measured Cloudflare subtotal | | 0.002317 |

The sample represented about 1,965 Object invocations with 1,872.67 ms
of CPU. Invocation types and open WebSockets complicate request billing.
The subtotal omits Object requests, Worker startup, retained storage and
other account activity. This window has no live R2 or cloud-to-Sprite
costs. It cannot predict daily use.

See the [installation and recovery instructions](../../cloud/README.md).
