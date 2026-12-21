# Live Working Tree publication and recovery

21 December 2026 · WVE-367 and PandoFS WVE-368

The new [SQLite publication path](../adr/0051-live-working-tree.md)
let the paired Mac and a named Computer read the same revision while
R2 archival could proceed independently. On one live run from t3-cloud,
the first revision was visible after **32.349 s**. The 10 s target
remains open. The isolated Mac run reached publication in 6.154 s.

## What we measured

Weave `7a721519` used PandoFS
[`b21b7fb`](https://github.com/jacobfvanzyl/pandofs/tree/b21b7fbe50c4ab1d66dd6b2542a22d96fa0b54e1).
The Linux CLI and sync engine ran as the T3 account. One fresh T3 session
used its existing personal link and a synthetic Git branch. The paired
Mac checked the command, read the files and exported the archive independently.
The live run used the existing reusable Sprite. No Pi turn was involved.

The [generated fixture](../../durable/cloud/test/worktree-fixture.ts) has
10,957 tracked files totaling 137,698,154 bytes. Two files of 5,233,552 bytes
each require multiple parts. Every digest of a checkout covers sorted
relative paths, executable flags and SHA-256 file digests. The source
variant has the same layout and lengths, with generated source text in
place of deterministic high-entropy bytes.

The table uses one run per condition. Read elapsed time from the start
of the authorized helper invocation. Preparation ends at the first
`upload` event. Transfer ends at `seal`. The last interval includes sealing
the ordered packs and publishing the revision. The total ends at
`published`. These times exclude the initial preview, MCP authorization
and Computer setup. Request sizes include application metadata through
publication and exclude HTTP headers, TLS and subsequent progress messages.

| Client and service | Prepare | Transfer | Seal and publish | Total | Request bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| t3-cloud to Personal, high entropy | 2.834 s | 24.801 s | 4.714 s | 32.349 s | 139,721,125 |
| Mac to local workerd, high entropy | 0.694 s | 4.663 s | 0.797 s | 6.154 s | 139,721,137 |
| Mac to local workerd, source | 0.694 s | 4.379 s | 0.789 s | 5.862 s | 16,017,466 |

All three used 47 requests through publication, including 39 binary
requests. The last upload progress event on t3-cloud arrived 2 ms before
the seal event. Compression saved about 89% of request bytes on the
source fixture. That variant ran locally only. The payload and network
conditions of a particular repository can be very different.

The [local benchmark](../../cloud/README.md#measure-git-worktree-sync-locally)
uses optimized helpers, the MCP client and the production bundle with a
loopback bucket. Its Computer is deliberately offline. A full test suite
run took 6.207 s and 6.712 s to publish the two variants. A repeat under
load took 16.162 s and 9.247 s. Avoid treating one timing as a guarantee.
The preceding WVE-365 measurements used a different route through the
Mac. They do not establish an exact speedup on t3-cloud.

## From a T3 checkout to a Sprite and back

The first `weave projects run` preview took 237 ms. After authorization,
`--request` took **101.274 s** for the entire round trip.

| Elapsed from resume | Observation |
| ---: | --- |
| 32.349 s | Published the full selection as revision 2 |
| 33.755 s | Local verification finished and the helper requested execution |
| 75.731 s | Helper observed the running command |
| 96.956 s | Helper observed successful publication of revision 3 |
| 101.274 s | The one-file edit was back in the VPS checkout |

The command receipt recorded 40.012 s between creation and start.
Installation progress covered the entire checkout. That interval includes
preparation and checking files on the Computer. The helper samples status,
so the table cannot isolate the duration of the Python process. One command
verified the entire checkout, changed a tracked file to 16 bytes and exited
0. The Git index digest, inode and timestamps were unchanged.

Next, a one-way publish changed that file to 14 bytes. Repeating with an
unchanged checkout sent no binary page and preserved revision 4.

| t3-cloud operation | Preview | Authorized invocation | Binary requests |
| --- | ---: | ---: | ---: |
| One tracked edit | 0.983 s | 3.316 s | 1 |
| Unchanged | 0.817 s | 1.480 s | 0 |

Both live invocations missed the 500 ms target. The local benchmark took 699 ms
and 375 ms for those authorized invocations. On the VPS, three isolated
one-way previews with fresh helper state and no network took 1.011 s,
1.229 s and 0.949 s. A one-way preview reads and hashes the selected files.
An edit also requires a guarded check before commit. A no-change result
still checks the exact remote head. Skipping payload transfer therefore
does not remove the cost of confirming the selection.

## Verification

- The paired Mac read the exact original bytes, Sprite edit and subsequent
  local edit. A 4,676-byte file took 1.179–1.359 s on three repeated CLI
  reads, including process and connection setup. Both split files matched
  in 2.407 s and 2.346 s. The isolated signed download test verifies a
  single request and no additional bucket reads for a resident file, even
  after restarting the Worker.
- While the upload was staged, the live head remained at revision 1.
  The archive had reached each published revision by the corresponding
  later status check. Those samples do not measure exact alarm delay.
  After the run all ten tree heads matched the corresponding archive IDs
  with empty queues. The nine existing revision IDs, both device pairings
  and the IDs and states of all five grants were unchanged.
- An [explicit flush and drain](../../cloud/README.md#live-revisions-and-the-r2-archive)
  matched the independently recorded revision 4 with zero pending bytes
  or objects. The standalone reader verified the four-revision history
  from 107 exported objects. Restoring revisions 2, 3 and 4 separately
  reproduced all 10,957 files and the expected checkout digest each time.
- A fresh local instance with the known Project ID and a synthetic catalog
  entry served signed historical reads from the copy and both split files
  after a restart. The backup contains file history. Recover the Dispatcher
  catalog, pairings, grants and any unarchived live state separately.
- The [MCP regression](../../durable/cloud/test/mcp.test.ts) named
  `packed Project reads survive a failed archive, restart and a cold restore`
  exercises failed archive writes, two named publications, restart,
  catch-up, a fresh Tree namespace and a retained independent pin. It
  runs with the release CLI and a local Worker. No Sprite is needed.

The two biggest live intervals were first installation on the Computer
and initial transfer. Time those independently when changing throughput.
For small edits, measure checkout verification separately from service calls.
