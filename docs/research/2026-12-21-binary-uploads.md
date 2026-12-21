# First publication from a T3 checkout

21 December 2026 · WVE-371 and PandoFS WVE-372

**The same 137.7 MB checkout reached Weave in 17.488 s, down from
29.209 s.** This saved 11.721 s (40.1%). The upload phase accounted for
10.885 s of the saving. The five-second goal remains open.

## Live comparison

Weave [`2ed53656`](https://github.com/jacobfvanzyl/weave/commit/2ed53656cf082b9fa1117e673e4a0978d4fec473)
used PandoFS [`1794ac3`](https://github.com/jacobfvanzyl/pandofs/tree/1794ac391fbc04495bda0f559bfd598a05c39b8d).
A fresh T3 session on t3-cloud used its existing trusted link to Personal
Weave. Each checkout had its own new Project and an empty helper cache.
The [fixture](../../durable/cloud/test/worktree-fixture.ts) contains
10,957 tracked files totaling 137,698,154 bytes, including two files that
span multiple upload pages.

Times start at the authorized `weave projects run . --request` invocation.
The first `upload`, `seal` and `published` events divide the intervals below.
The preview (250 ms this time), MCP authorization and Computer startup
are outside this measurement. Each version ran once with the same
deterministic high-entropy files. Network and service load may vary.

| Version | Before upload | Upload | Seal and publish | First publication |
| --- | ---: | ---: | ---: | ---: |
| [Previous](2026-12-21-computer-attachments.md) | 3.459 s | 23.050 s | 2.700 s | 29.209 s |
| Direct upload | 2.640 s | 12.165 s | 2.683 s | 17.488 s |

The older helper already sent binary HTTP bodies. It decoded Base64
from the local sync engine first. The new path removes that conversion
and overlaps independent pages. Both versions sent roughly 140 MB.

| Through publication | HTTP requests | Binary uploads | Request body bytes |
| --- | ---: | ---: | ---: |
| Previous | 47 | 39 | 139,721,125 |
| Direct upload | 46 | 41 | 139,600,773 |
| Separate source checkout | 45 | 41 | 15,897,050 |

For the last row, `weave projects publish` uploaded generated source with
the same paths and file lengths. It spent 2.158 s before upload, 7.915 s
uploading and 3.442 s sealing and publishing. Even with 89% fewer request
bytes it took **13.515 s**. Both the content and command differed, so
this comparison cannot isolate the effect of compression.

## What changed

1. The [sync engine](../../pandofs/src/bin/weave-sync-engine.rs) passes
   length-prefixed metadata and binary file bodies to the helper. Only
   the helper holds credentials.
2. The Dispatcher issues a two-minute [upload lease](../../durable/cloud/upload-lease.ts)
   bound to the caller, request, grant version, Project, base and operation.
   The Worker can send bodies directly to the Tree. The lease only permits
   staging. Unlinking blocks new leases and outstanding receipts.
3. The [helper](../../host-client/src/project/upload.rs) refills up to
   six slots as receipts arrive, including parts of large files. The Tree
   reads three bodies at a time and queues at most twelve. Durable receipts
   allow out-of-order completion and recovery after lost replies.
4. PandoFS seals the ordered receipts. The helper compares that root with
   its selected files and checks Git again. One conditional commit checks
   permission and base revision before making the new revision visible.
   A retry resolves the same operation.

See the [wire format and compatibility rules](../../pandofs/README.md#packed-worktree-transfers)
and the [unchanged T3 commands](../../durable/mcp/files.md#run-from-a-local-git-worktree).

## Where time remains

Cloudflare invocation events for the two synthetic Projects give a way
to distinguish overlapping requests from serial work. For each transfer,
41 successful edge requests had the receipt response size. Median request
duration was 1.471 s for high entropy and 0.880 s for source. For high
entropy those durations add up to 60.807 s inside a 12.165 s upload
window, consistent with about five requests in flight on average.

| Tree RPCs | Calls before the seal window | CPU in those calls | CPU in the largest call near seal |
| --- | ---: | ---: | ---: |
| High entropy | 46 | 7.601 s | 1.798 s |
| Generated source | 45 | 5.181 s | 1.934 s |

For each Tree, count RPCs before the second containing its highest-CPU
call. Include setup and exclude alarm invocations. Each selected RPC
had weight one. The timestamps have one-second resolution. The
largest call coincided with sealing, but these events cannot attribute
time to individual functions. CPU and request durations overlap with
the client timer and must not be added to it.

The live Tree accepts a revision in SQLite and [archives to R2 in the
background](../../pandofs/cloud/archive.ts). To check that boundary, a
local workerd control alternated normal and paused archiving on fresh
Trees with the same high-entropy input. Only the test wrapper's Tree
alarm handler changed. It returned immediately in the paused case.

| Local archive | Order in six runs | Time to publication | Median |
| --- | --- | --- | ---: |
| Normal | 1, 4, 5 | 3.279, 3.060, 3.234 s | 3.234 s |
| Paused | 2, 3, 6 | 3.022, 2.966, 3.088 s | 3.022 s |

Every case published revision 2 without launching a Computer. The paused
cases still had 151,353,245 bytes queued and no archived revision.
In the normal cases the archive had reached revision 1. This confirms
the foreground path can finish before R2 catches up. The 212 ms median
difference describes this local test only. It cannot measure production
contention with background archival.

The next useful measurement is per-stage CPU on the deployed Tree for
decoding, validation, SQLite writes and seal readback. The [PandoFS
measurements](https://github.com/jacobfvanzyl/pandofs/blob/1794ac391fbc04495bda0f559bfd598a05c39b8d/docs/research/private-binary.md#where-time-went)
explain which storage checks can be reused. Even if transfer were free,
the two other intervals in the high-entropy run totaled 5.323 s.

## One Sprite command and three independent restores

The authorized helper invocation took **74.933 s** end to end.

| Interval | Duration |
| --- | ---: |
| Resume through first publication | 17.488 s |
| Final local verification through launch request | 0.883 s |
| Launch request to local reconciliation | 53.439 s |
| Reconcile, apply the edit and return | 3.123 s |

The third interval includes installation, startup, verification, the
command, publication and polling. The command receipt recorded 30.999 s
between creation and start within that interval. The previous cold
command was read-only. This one made an edit, so the end-to-end times
measure different work.

The single bounded command on the existing `fly-sprite` checked that
`.git` was absent and verified all selected paths, executable flags and
file contents. It replaced one 4,677-byte file with the 16 bytes
`from-fly-sprite\n` and exited zero. The helper applied revision 3 back
on t3-cloud. Both Git indexes and commits were unchanged. The paired Mac
verified the command receipt and read both versions of the file by
revision.

Both archives reached their exact live heads with no pending objects
before export. The paired Mac exported 91 objects for source and 99 for
the high-entropy Project. An independent offline reader restored the
source checkout at revision 2 and the other checkout at revisions 2 and
3. All three digests matched the expected paths, modes and file bytes.

## Reproducing the local checks

Use the [release build and workerd benchmark](../../cloud/README.md#measure-git-worktree-sync-locally).
Each case uses a new local Worker with an offline Computer and checks an
initial, edited and unchanged selection. To exercise interruption,
out-of-order receipts, revocation and changed Git selections, run the
same test file without the test name filter.

Three additional fresh macOS runs of that benchmark gave these times
through the first `published` event. Local load varies. A separate run
during a Git checkpoint push took 17.679 s and 6.037 s respectively.

| Fixture | First | Second | Third | Median |
| --- | ---: | ---: | ---: | ---: |
| High entropy | 6.715 s | 4.147 s | 5.770 s | 5.770 s |
| Generated source | 4.436 s | 4.738 s | 4.858 s | 4.738 s |

On t3-cloud an earlier release candidate sent the high-entropy checkout
to an immediate loopback receiver in 2.536 and 2.409 s for the upload
phase alone. The same control previously averaged 7.32 s. The receiver
consumed real frames and returned synthetic receipts. It stopped before
sealing. This isolates local work in the helper, disk and HTTP path.

Separate compatibility tests exercised older engines, helpers and Workers
and resumed interrupted transfers across upgrades. After restarting a
local Worker, a large attachment test sent zero file bytes on reuse and
only the 10-byte outgoing and 15-byte incoming changes on the edited run.
