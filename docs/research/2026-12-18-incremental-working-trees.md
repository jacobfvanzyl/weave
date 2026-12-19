# Incremental Working Trees on the personal Sprite

18 December 2026 · WVE-348 and WVE-347

The personal installation can import a project, serve files with no Computer
online, and reuse a private Fly Sprite across commands. The [operator
guide](../../cloud/README.md#import-a-project) covers preview, import,
publication conflicts, backups and restore. All measurements below use UTC.

## What ran live

We used one existing Personal installation, one private R2 bucket, the
installed Mac client and the same reusable Sprite. Both device pairings
survived. We did not operate the physical iPad or send a new model request
during these measurements. Pi still uses the existing subscription grant.

The live project contained **synthetic data only**. We generated 1,500
distinct files with sizes and modes from a Weave checkout, added an
executable and a 9,437,291-byte binary, then checked the complete inventory
by path, hash, length and executable bit. It totaled 33,549,024 bytes and
13 executables. The Working Tree was empty at revision 14.

| Action | UTC start | Elapsed | Revision | What we checked |
| --- | --- | ---: | --- | --- |
| Preview | 15:05:40 | 10 s | 14 | Selection, replacements and scope |
| Import | 15:06:06 | 237 s | 14 → 15 | Published all 1,502 files under one new folder |
| First Process | 15:10:38 | 130 s | 15 → 16 | Verified files, renamed an executable, flipped a binary byte, saved a result and exited 7 |
| Paired edit | 15:17:10 | 6 s | 16 → 17 | Signed Mac added a 12-byte file while the Sprite was cold |
| Second Process | 15:20:54 | 70 s | 17 → 18 | Verified 1,504 published files and two local files, removed only the fixture and exited 0 |
| Flat export | 15:22:20 | 212 s | 18 | 1,858 objects, 34,820,267 bytes, including retained history |
| Owner audit | 15:35:16 | 285 s | 18 | Independently checked all retained revisions over bounded reads |

The two Process timings include setup, command, publication and cleanup.
The workloads differed. The first exercised checkout and a changed large
file, the second exercised incremental reuse and a large deletion.
A one-byte edit to a large file can still transfer that entire file.
The second run found the dependency cache and local `.env`, which were
absent from the published tree.

A signed client read the edited binary at the pinned revision in 37 chunks
and verified the full hash. The first run exposed CLI timeouts during long
transfers. After the fix, the second run returned status and output during
checkout and publication. The private export retained all 14 earlier
revision IDs and the four new revisions. The independent Rust reader
restored the empty head and the complete revision 17 with 1,504 files,
33,549,052 bytes and 13 executables.

The original single-request audit failed on this history. The owner
command now verifies the retained history on the trusted Mac, using
ETag-pinned ranges from the Worker. It checks the head again at the end.
A damaged object and a moving head each failed the local test. The full
independent restore remains the recovery test for large histories.

### Versions and final checks

The import and first Process used `bc973c45`. The second used `b55f56d0`.
The final Worker version `778fe48a-3d89-458d-a0cb-3786c06c53dc` took
100% of traffic at 16:29 UTC. It included the paged owner audit,
[PandoFS 917c55a](https://github.com/jacobfvanzyl/pandofs/tree/917c55a57cfa77fdbaea8dd16fc715f3b77e5451)
and the alarm checkpoints in `abd4aeb6`. The checkpoint tests below ran
locally against the deployment bundle. No live Process was relaunched.

The final readback matched both original device identities and pairing
times, the existing Sprite identity and grant, six earlier Process receipts,
the two new outcomes and the revision 18 head. New signed Mac reads of
revision 17 confirmed the paired text edit and the binary's edited tail.
The private bucket had no public endpoint or custom domain. Its only
lifecycle rule cleaned up incomplete multipart uploads after seven days.

### Installed CLI follow-up

The signed Mac CLI streamed the 9,437,291-byte fixture from retained
revision 17 with one `weave tree read --revision` command. All 37 chunks
matched the original edited file's SHA-256 when hashed together. The
download took 50.47 seconds over the live connection. This check made
no edits and required no Sprite or model request.

The [19 December follow-up](2026-12-19-working-tree-downloads.md) timed
the same file and revision after replacing paged reads with a verified
binary stream. The installed Mac CLI took 3.46 seconds at the median.

## Checks away from live infrastructure

The [cloud tests](../../durable/cloud/test/fly.test.ts) use workerd with
local R2, a simulated Fly control plane and the production Python helper.
A clean Weave archive at `a7b3c628` contained **1,513 files, 24,253,625
bytes and 12 executables**. Both cold and warm launches checked every byte
and mode. An independent restore from the 1,774-object export reproduced
the archive alongside the fixture's own file. A separate isolated build
forced checkout to pause every four body requests. Both commands still ran
exactly once across fresh Worker and helper sessions.

The [transfer tests](../../durable/cloud/test/replica.test.ts) cover partial
files, moves, mode changes, altered local indexes, unconfirmed publication,
conflicts and reuse. The [Computer queue tests](../../durable/test/pool.test.ts)
verify that clean checkpoints keep the same lease and charge the reservation
once. Cancellation, revocation, an updated revision or no progress prevent
launch. An uncertain launch remains uncertain. A checkpoint cannot repeat it.

The queue resumes after an authenticated helper has exited cleanly. It
checks the same target again, rescans the disk and uses the local manifest
only if its digest matches the pinned plan. The default transfer budget
is 512 body requests or seven minutes with a safe stopping point at a file
or staged page boundary. Actual invocations also need time for the rest
of a split file, scans and shutdown. A single slow scan or provider failure
can still exceed [platform limits](https://developers.cloudflare.com/durable-objects/platform/limits/).
A stopped copy without confirmed publication stays available for recovery.

The final local regression runs included 79 cloud tests, 197 native tests
with 10 opt-in skips, 15 Worker tests with the real Dispatcher, 65 PandoFS
integration tests, type and generated contract checks and the two-device
rehearsal with no Hosts. The tests included an actual Rust client. The
project source stayed local.

Two WebKit checks used the built app in MacBook and iPad layouts with
isolated pairings. A further run opened nested files in the imported
Weave project, compared their text with the source and resolved a
two-device editing conflict without losing the draft. The checkout's
largest file was 1,052,032 bytes. Nine files exceeded the editor limit.
The widest directory contained 124 children.

### Client boundaries

In local workerd, the release CLI streamed a synthetic 256 MiB binary
through the paired directory into a SHA-256 digest. The first bytes
arrived after 44 ms and the digest matched at 23.88 s. macOS
`/usr/bin/time -l` reported 16,515,072 bytes of maximum resident memory
for the CLI. The import and Worker ran separately. These loopback timings
exclude the latency of the live service.

The [WebKit check](../../app/scripts/cloud-check.ts) used Mac and iPad
layouts with 4,097 siblings, including a 9 MiB binary. It browsed to
the final entry, went back a page, refreshed and opened an edit from the
other client. The [CLI check](../../durable/cloud/test/tree-cli.test.ts)
replaced a large file with exactly 256 KiB, then compared the retained
and current revisions against their respective source bytes.

### Split file boundary

One production bundle test used 1,400 small files and a 268,435,456-byte
binary made of 64 distinct 4 MiB parts. The first command checked every
part and flipped the final bit. The second checked the edited version
after restart. The independent reader verified four revisions and restored
the edit and all 1,400 neighbors from 1,648 objects (273,084,091 bytes).

### Many small files

Another isolated workerd run used the byte-identical deployment bundle
and 33,024 distinct 704-byte files in 129 folders. Preview and import
took 809 seconds together on the external build volume under load. After
a restart the source matched the committed head. The first Process needed
two checkout sessions at the normal 512-request threshold. It launched
once, checked all 33,024 files, kept a local dependency and published a
result on exit 7. The second Process used one checkout session and checked
all 33,024 files again, plus the local cache. Two approvals produced two
launches. The independent Rust restore from 33,814 objects reproduced
the initial 23,248,896 bytes and all 129 executable flags alongside one
fixture-only file. This test used the full offline reader for the history.

### 100,000 files and 10 GiB

The [opt-in disk test](../../durable/cloud/test/replica-scale.ts) uses
the real framed transport, a fresh Python helper per session and a
synthetic upstream range store. It creates 100,000 distinct files on
disk with exactly 10 GiB of content. No provider ran this workload.
On an otherwise suitable volume with more than 20 GiB free, set
`TMPDIR` to an existing private directory and run
`node durable/cloud/test/replica-scale.ts --large` under Node 24.

The first checkout read the manifest in 196 pages. The five checkpoint
counts were 81,256, 62,512, 43,768, 25,024 and 6,280 files remaining.
It took 996 seconds from fixture startup to verified installation with
concurrent tests on that volume. The first publication took another 285
seconds, the warm attach took 134 and confirming no further edits took
282. The whole run took 1,698 seconds before teardown. File payloads totaled
10,737,418,240 bytes down and five bytes up. The harness counts protocol
frames separately. Reusing content still requires reading the disk.
These are local timings. The installed 10 GiB Sprite cannot fit the
10 GiB test plus its system and working space.

## Usage and cost

The [Fly usage API](https://docs.fly.io/sprites/api/2026-12-01/usage/read-sprite-usage)
reported the following for this Sprite. Network bytes include protocol
traffic. These two runs illustrate different workloads. Transfer ratios
will vary by project.

| UTC interval | CPU seconds | Reserved RAM byte-seconds | Network in / out, bytes | Storage writes / attempts | Estimated USD |
| --- | ---: | ---: | ---: | ---: | ---: |
| 15:10–15:13 | 5.750293 | 23,333,781,504 | 33,910,247 / 9,672,380 | 226 / 542 | 0.001334–0.002914 |
| 15:20–15:23 | 3.952701 | 9,874,165,760 | 282,133 / 103,427 | 120 / 354 | 0.000703–0.001873 |

[Fly list rates](https://docs.fly.io/sprites/sprites-2/overview) give about
**$0.0020–$0.0048 combined** for these counters. Both reports were partial.
The calculation uses reserved bytes as a memory proxy. It includes
1,625,693,069 and 1,685,744,234 hot byte-seconds, and 0 and 1,023,223,080
cold byte-seconds respectively. The first estimate uses reported writes.
The second prices every storage attempt as a write to allow for listings.
Neither is a bill. Future storage, egress, credits and taxes are excluded.
The same Sprite was cold after both commands, with its [monthly limit](https://docs.fly.io/sprites/sprites-2/spend-limits)
still set to $5. Fly reported one whole cent for the month at readback.
Metering can lag. Cold storage and storage egress are extra.

### Cloudflare

These [Cloudflare SQL estimates](https://developers.cloudflare.com/api/sql/methods/datasets/)
cover the Worker and its Durable Objects, including connected devices, and
the private bucket. The API applies sampling weights to `count(*)` and
`sum(cpuTimeUs)` automatically. Each interval ends at the start of the
second after completion. The export window includes an overlapping attempt
at the earlier audit.

| Activity | Worker calls / CPU ms | Durable Object calls / CPU ms | R2 200 / 404 |
| --- | ---: | ---: | ---: |
| Import | 87 / 147.768 | 481 / 2,891.189 | 3,677 / 82 |
| First Process | 53 / 34.470 | 380 / 3,164.445 | 1,997 / 220 |
| Second Process | 86 / 57.935 | 523 / 1,137.075 | 552 / 61 |
| Flat export | 1,965 / 1,342.230 | 2,281 / 2,419.214 | 2,833 / 9 |
| Owner audit | 2,135 / 1,247.753 | 2,589 / 2,064.560 | 1,979 / 15 |

All sampled 404s were checks for absent compatibility markers. The SQL
dataset did not distinguish reads from writes. At [R2 Standard marginal
rates](https://developers.cloudflare.com/r2/pricing/), pricing all 6,226
successful operations in the first three windows as Class B gives $0.00224.
Pricing them all as Class A gives $0.02802. These are scenarios before
allowances or billing increments. [Worker calls and CPU](https://developers.cloudflare.com/workers/platform/pricing/)
in those windows add about $0.000073 at marginal rates. Object CPU time
cannot price [active duration or SQLite rows](https://developers.cloudflare.com/durable-objects/platform/pricing/).
We lack those counters for these windows and cannot infer the total bill.

## Limits for daily use

- The [import](../../cloud/README.md#import-a-project) overlays one
  shared root. Review replacements, excluded paths and secrets. Import
  does not create a live mirror of the source folder. A Git root supplies
  tracked working bytes, including dirty edits, without history, untracked
  files or submodules.
- Commands work on the approved snapshot and publish after stopping.
  Edits made directly in R2 while a Process runs can require explicit
  [recovery](../../cloud/README.md#recovery-and-cleanup).
  Local dependencies can survive, so use the Sprite for trusted code.
- The [storage profile](https://github.com/jacobfvanzyl/pandofs/blob/917c55a57cfa77fdbaea8dd16fc715f3b77e5451/docs/service/private.md)
  allows 131,072 regular files, 262,144 entries including directories,
  256 MiB per file, 32 GiB of logical data and 16,384 retained revisions.
  Weave limits each path to 512 UTF-8 bytes. The actual 10 GiB Sprite
  needs room for its system, caches and temporary files. Scans, request
  budgets and the shape of the tree can constrain a smaller project.
- Use the [current client limits](../../cloud/README.md#working-tree-files)
  when choosing a project. The text editor accepts 256 KiB. Direct file
  operations and Pi searches have independent bounds.
- The bucket is private and operator-readable. Removal preserves history.
  PandoFS client-side encryption remains separate. Save a verified backup
  and an independent revision ID before relying on the installation.
