# Reusing a Computer attachment from a T3 checkout

21 December 2026 · WVE-369 and PandoFS WVE-370

An unchanged checkout reached the command request in **1.038 s** with
no file upload or local content hashing. The full round trip still took
**34.650 s**. Of that, 32.469 s fell between asking the Computer to run
and starting local reconciliation. This includes launch, checks on the
Computer, the command itself, publication and client polling.

## Live test

Weave `ca03559b` used PandoFS
[`03cdbe9`](https://github.com/jacobfvanzyl/pandofs/tree/03cdbe9fc6c1f5facd0bf62ff2d6dec6e5d49fc0).
One fresh T3 session on t3-cloud used the existing trusted link, a new
synthetic Git checkout and one previously provisioned `fly-sprite`.
All three [worktree runs](../../durable/mcp/files.md#run-from-a-local-git-worktree)
used the same Computer, Working Tree and private helper state.

The [generator](../../durable/cloud/test/worktree-fixture.ts) produced
10,957 high-entropy files totaling 137,698,154 bytes. Each command
verified all paths, modes and contents against the expected digest.
The first two commands only read files. For the last one, T3 replaced one
4,677-byte file with 14 bytes. The command verified this input and wrote
16 bytes back to the same path. All commands exited zero, including
the two that left the head unchanged.

| Run | Revision in → out | Sync to Weave | Start, run and publish | Sync back | Total |
| --- | ---: | ---: | ---: | ---: | ---: |
| First attachment | 2 → 2 | 30.090 s | 56.801 s | 1.127 s | 88.018 s |
| Unchanged | 2 → 2 | 1.038 s | 32.469 s | 1.143 s | 34.650 s |
| Edited | 3 → 4 | 3.266 s | 34.756 s | 3.464 s | 41.486 s |

Each row is one observation. Times use one monotonic clock on the VPS.
Start at `weave projects run . --request`, split at the first `launch`
and `reconcile` events, and stop when the helper returns. The separate
previews took 249, 280 and 411 ms. MCP authorization, agent response time
and the harness's independent Git and file checks are outside these totals.
The test harness, including independent checks, measured 95.021, 41.525
and 48.904 s for the same three invocations. The command receipts recorded
25.537, 12.003 and 13.187 s respectively from creation to start. These
intervals fall inside the middle column.

During the unchanged run the helper first observed `publishing` at
16.761 s and `succeeded` at 33.501 s. Progress is sampled. These times
cannot separate Fly, filesystem, network and alarm latency. The Computer
still reads the actual files before execution and verifies the stopped
copy afterwards. The test command itself also reads every file.

## What crossed the network

| Run | Selected bytes up / down | Binary requests / replies | All request / response body bytes | Local bytes hashed |
| --- | ---: | ---: | ---: | ---: |
| First attachment | 137,698,154 / 0 | 39 / 0 | 139,726,852 / 10,605 | 137,698,154 |
| Unchanged | 0 / 0 | 0 / 0 | 1,511 / 4,197 | 0 |
| Edited | 14 / 16 | 1 / 1 | 7,553 / 105,557 | 30 |

These are the helper's [progress counters](../../durable/mcp/files.md#follow-a-transfer)
through `applied`. Body counters include metadata, status and logs on
the VPS connection. They exclude HTTP headers, TLS, retries and traffic
between Weave and the Computer. Local hashing counts verification passes,
excluding any separate reads for transmission. The unchanged run reused
10,957 digests twice. Before launch it sent two requests with just 112
bytes of bodies. The edited run hashed one outgoing and one incoming file.

For a new checkout, the first `upload` event took 3.459 s. The interval
through `seal` took another 23.050 s. Sealing and publishing took 2.700 s,
bringing the first visible revision to 29.209 s. First publication used
47 requests and 139,721,125 request body bytes, the same volume as the
[previous run](2026-12-21-live-working-trees.md). The initial 10 s
publication target is still open. The previous first command edited a
file and ran under different conditions, so the totals do not establish
a controlled speedup.

A separate upload-only preview benchmark on the VPS ran offline with the
old and updated binaries, each starting with an empty private cache. The
first preview went from 853 to 1,170 ms. The median of three subsequent
previews went from 826 to 753 ms. Enumerating Git paths and checking
metadata still cost time even with zero content reads.

## Independent verification

- The paired Mac matched all three command IDs, outputs, exit codes,
  input revisions and publication receipts. It read the original, VPS and
  Sprite bytes at their exact revision IDs. The returned edit was the
  only unstaged change. The Git index digest and commit stayed unchanged.
- The archive already matched revision 4 with an empty queue before export.
  The [offline reader](../../cloud/README.md#independent-recovery) verified
  the four-revision history in a copy of 107 R2 objects. Separate restores
  of revisions 2, 3 and 4 matched the three expected full checkout digests.
  The existing ten Working Tree heads, device pairings and grant records
  retained their original identities and states.
- The [local attachment test](../../cloud/README.md#measure-git-worktree-sync-locally)
  instrumented the Computer connection with four extra fixture files.
  The first transfer sent 10,961 manifest entries and 137,698,321 bytes.
  After a Worker restart, the same checkout sent zero entries and zero file
  bytes. A change sent one entry and ten bytes. The helper applied a
  15-byte edit even though the command exited 7. The test exercises a
  simulated provider with the real transfer code.
- A verified match can skip the manifest. A changed revision can reuse
  equal subtrees after verifying the new root. A missing proof, changed
  selection or unsafe filesystem requires verification or stops the run.
  Keep the private state with its checkout. Use `WEAVE_FULL_SCAN=1` on
  each helper invocation if disk change tracking cannot be trusted.
  This workflow syncs around a command. It does not run continuously.
