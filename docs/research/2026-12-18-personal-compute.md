# Moving a Working Tree between Linux and a Mac

WVE-326 and WVE-345, 18 December 2026. Weave `afc1b213` uses
[PandoFS `7219cdc`](https://github.com/jacobfvanzyl/pandofs/tree/7219cdc12effcc300cd19a34932244b3d9b95f23).
The signed MacBook and iPad clients reconnected to the live Cloudflare
Dispatcher. Inference stayed blocked after the subscription endpoint
returned HTTP 403. Cloudflare returned 10042 pending R2 activation.

The file and compute runs used the production Worker bundle in local
workerd with SQLite, local R2, two signed test clients and **real Fly
Sprites**. The harness permitted only the scoped Fly API calls. All files
were synthetic. Neither the homelab nor another Host provided compute.
The Mac ran the service for these tests. A physical iPad starting a Sprite
while both machines are offline remains a separate check.

## Linux to Mac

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

## Failure cases and timing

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

## Usage and cost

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
cold storage. No standing grant was funded.

For the live `weave` Worker, the UTC window was 08:00 inclusive to 10:10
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
