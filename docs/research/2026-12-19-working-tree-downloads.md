# Working Tree downloads

19 December 2026 · WVE-348 and WVE-349

The installed Mac CLI downloaded the [same synthetic file from revision
17](2026-12-18-incremental-working-trees.md#installed-cli-follow-up) in
**3.46 seconds** at the median. The earlier run took 50.47 seconds.
All three new reads produced exactly 9,437,291 bytes and the SHA-256 of
the original edited file. Revision 18 remained current.

## Live Mac measurements

We invoked `weave tree read` with the file path and `--revision` from a
fresh process each time. A monotonic timer started before launch. We
hashed stdout as it arrived and checked the exit status. These times
include establishing the paired connection and downloading from Personal.

| Installed client run | First bytes | Complete |
| --- | ---: | ---: |
| 1 | 2.934 s | 4.407 s |
| 2 | 1.997 s | 3.462 s |
| 3 | 1.820 s | 3.160 s |

A separate check of the signed binary before installation took 3.493 s.
The comparison uses one previous run and three installed runs on different
days. Neither the network conditions nor the service cache were controlled.
The reads used the existing device pairing. No upload, live Sprite launch
or model request was needed.

### Live interruption

One additional invocation used a temporary loopback tunnel scoped to the
CLI process and the paired Worker origin. The tunnel forwarded encrypted
bytes and closed the first connection after 3,162,112 verified output
bytes had reached the local test sink. The CLI opened one new connection
and finished in **5.84 seconds** with exit 0. The second connection carried
6,293,959 bytes toward the client including TLS and HTTP framing, less
than a complete download. We compared each output block with the original
file as it arrived and checked the final length and SHA-256. This run is
excluded from the uninterrupted median.

### Deployment

Worker version `b89eba26-cb23-4245-b02b-cb5aef438632` ran the service
from `f063a3d9`. The signed Mac CLI includes `db90dc40` and the native
app includes `017905c7`. After relaunch, the Mac reconnected. Both device
IDs and pairing times, the Computer grant and the exact tree head matched
their values before deployment. The physical iPad was unavailable. Its
signed build passed signature and provisioning checks only.

## Where the work went

We replayed the two algorithms against a saved copy of the private bucket
at revision 18. Both requested the file at revision 17. The local bucket
wrapper counted each GET, including misses, and the sizes of the objects
returned. The columns below describe that replay. Live billing and
transfer times cannot be inferred from the counts.

| Reading strategy | File requests | Bucket GETs | Payload GETs | Bytes read including metadata |
| --- | ---: | ---: | ---: | ---: |
| 256 KiB directory reads | 37 | 666 | 37 | 139,861,705 |
| Pinned binary stream | 1 | 12 | 3 | 9,442,881 |

Each old request resolved the path twice and verified a full storage
block to return a small slice. The new path opens a single
[PandoFS stream](https://github.com/jacobfvanzyl/pandofs/blob/aeb612dcac32b53859641df004f4c205435d6da2/docs/service/private.md#stream-one-published-file)
and reads the two 4 MiB blocks and the tail once each. Prefetch is bounded
to the next block. The Dispatcher batches small RPC fragments into 128 KiB
writes. Computer checkout uses the same reader for large published files
and passes 4 MiB blocks to its existing verified transfer protocol.

## Integrity and interruption

The [Dispatcher](../../durable/cloud/download.ts) checks a device proof
for one GET on the paired origin. Resuming requires the original revision,
an open-ended byte range and the original content digest in `If-Match`.
Each attempt signs a fresh nonce. The [shared client](../../host-client/src/download.rs)
checks the response headers, hashes the assembled bytes and checks EOF.
The app offers the verified temporary file to the system picker. For CLI
output, [check the exit status before replacing a file](../../cloud/README.md#working-tree-files).

The [paired CLI test](../../durable/cloud/test/tree-cli.test.ts) replaces
the current file and cuts every full read of its old revision after
393,229 bytes in the test Tree. Only a signed continuation can complete
the transfer. Separate [Worker checks](../../durable/cloud/test/download.test.ts)
cover revocation during a read, reuse of a proof after restart, a missing
empty blob and failed transfers. We exercised cancellation and progress
on Mac, tablet and phone layouts in WebKit and Chromium.

In local workerd the installed, signed CLI streamed a freshly generated
256 MiB file from an isolated bucket using a disposable pairing. The first
bytes arrived in 68 ms and the SHA-256 matched at 4.648 s. macOS reported
17,727,488 bytes of peak resident memory for the CLI. Import, server and
hashing ran in separate processes. This tests the size boundary on loopback.

The isolated [Computer test](../../durable/cloud/test/fly.test.ts) used
1,503 synthetic files totaling 28,546,570 bytes. It checked each file
and its executable bit on cold checkout and reuse. Both commands exited
7, the edit was published and the second device could read it.
