# Weave runtime helpers

Build with Rust 1.95 from the Weave root. This crate has its own lockfile
and builds independently of the Host and its terminal dependencies.

```sh
cargo build --release --locked --manifest-path compute/runtime/Cargo.toml
cargo test --locked --manifest-path compute/runtime/Cargo.toml
cargo clippy --locked --manifest-path compute/runtime/Cargo.toml --all-targets -- -D warnings
node --test durable/test/agent-workspace.test.ts durable/test/agent-attachments.test.ts
node --test durable/cloud/test/replica.test.ts durable/cloud/test/stream.test.ts
```

The source tests use `compute/runtime/target/release/weave-runtime`. On
Linux the Agent needs Landlock ABI 3 or newer and `libseccomp.so.2`.
macOS permits file operations only. Bash commands remain Linux-only.
The Agent installer copies the binary beside its JS bundle. The Host
connector looks beside the installed `weave`. Keep these directories
outside writable Projects. Never install this binary setuid.

## Upgrade order

1. Drain commands and resolve outstanding transfers before replacing an
   image. Changing Environment setup changes its digest. Review proposals
   created under the old Environment again. Existing replica indexes,
   checkout paths, file proofs and command receipts retain their formats.
2. Install matching Host binaries together. On reusable Sprites install
   the Linux binary at `/usr/local/libexec/weave-runtime` as root, mode 0755,
   before changing the Worker. Keep `compute-task`, `compute-directory`
   and `pandofs-attach` root-only. Preserve the existing sudo command list.
   Only the unprivileged replica and lease cleanup need direct execution.
   Rebuild [Docker Sandbox images](../../docs/research/2026-12-28-sandbox-zero.md)
   with the same binary and the root-only wrappers. Existing images retain
   their old helpers until replaced.
3. For production Worker builds install the Rust target with
   `rustup target add x86_64-unknown-linux-musl`. The build embeds the
   compressed static executable for single-use Sprites. Each transfer
   expands it to a fresh private file via Bash, base64 and gzip, then
   removes it on exit. Reusable transfers send only framed requests.
   Keep the previous Worker and binaries together for rollback.

The independent Linux supervisor exercise in
[supervisor.py](../test/supervisor.py) requires a disposable container with
private mount and PID namespace support. Python is a test driver there.
The installed supervisor and its controls run in Rust.
