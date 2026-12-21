# Direct directory sync through the standalone CLI

WVE-373, 21 December 2026. These checks used the packaged Compute CLI,
its SQLite controller, two isolated directories on the same Apple
silicon Mac, Node 26.12.1 and release builds of the Rust supervisor and
[PandoFS verifier](https://github.com/jacobfvanzyl/pandofs/tree/4803f8078c627e31f084166a0c05a96ed03095e6).
No hosted Working Tree, remote Computer or object store participated.
The [earlier hosted measurement](2026-12-21-computer-attachments.md)
includes network and service costs absent here.

Each [run](../../pandofs/direct/benchmark.mjs) created a fresh owner
directory and [10,957 synthetic binary files](../../durable/cloud/test/worktree-fixture.ts)
totaling 137,698,154 bytes. The first command transferred the checkout.
The next used it unchanged. The third changed one byte in a 5,233,552-byte
file and returned a new file containing that byte. The fourth ran after
restarting the controller, retaining the same two directories. Each
command checked executable mode and size. Both verifiers checked the
snapshot. The fixture checked the returned byte independently.

| Command | Wall time across three trials (ms) | Median (ms) | Streamed to Computer (B) | Returned (B) |
| --- | --- | ---: | ---: | ---: |
| Initial | 11,979 / 7,653 / 13,591 | 11,979 | 139,357,171 | 0 |
| Unchanged | 1,905 / 1,507 / 1,965 | 1,905 | 0 | 0 |
| One-byte edit and result | 4,455 / 4,399 / 4,893 | 4,455 | 24,132 | 629 |
| Reopened | 1,772 / 1,689 / 2,002 | 1,772 | 0 | 0 |

The timer starts at CLI invocation after fixture creation and controller
startup. It stops after the CLI has received the command outcome and
file result. Transfer counts cover binary streams and exclude control
messages. Zero streamed bytes still requires planning and verification.
Local disk activity and concurrent builds can vary. Three runs show
the behaviour of this fixture and provide no network latency guarantee.

| Median by phase (ms) | Preparation through verification | Verified input to writer stop | File return |
| --- | ---: | ---: | ---: |
| Initial | 10,827 | 68 | 707 |
| Unchanged | 790 | 58 | 759 |
| One-byte edit and result | 2,510 | 77 | 1,755 |
| Reopened | 818 | 85 | 702 |

Phase medians are independent. CLI startup, polling and response handling
also contribute to total wall time. A separate integration check captured
the publication timer for an existing hosted tree. The first client exited
7 after editing a file. Retrying the same request returned its original
command ID, and the second client read the new bytes at revision two
through MCP. This used an isolated PandoFS repository with a test bucket.

## Reproduce

Use the [adapter setup](../../pandofs/direct/README.md) through
`./pandofs/build --direct` to build Compute and its optional workspace
module and export `COMPUTE_BINARY`. From the Weave repository root,
build the release verifier from the exact source resolved by the adapter.

```sh
manifest=$(cargo metadata --locked --manifest-path pandofs/Cargo.toml --format-version 1 \
  --filter-platform "$(rustc -vV | sed -n 's/^host: //p')" |
  jq -er '.packages[] | select(.name == "pandofs") | .manifest_path')
cargo build --release --locked --manifest-path "$manifest" --features s3 \
  --bin pandofs-attach --target-dir "$PWD/pandofs/target"
export PANDOFS_ATTACH="$PWD/pandofs/target/release/pandofs-attach"
node pandofs/direct/benchmark.mjs
```
