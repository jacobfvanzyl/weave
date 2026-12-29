# Weave builds, installation and Linux checks

Run commands at the repository root. Confirm the intended machines before installing or restarting services.

## Holder and Host installation

`weave-holder`, which keeps the Host's terminals (ADR 0022), builds with the rest. Its first
build on a computer fetches the pinned Ghostty with git and builds libghostty-vt into
`~/.cache/weave/ghostty`, once per pin, which needs the network and takes a couple of minutes.
Unless `$ZIG` or `PATH` has the pinned Zig, it downloads that first. See `holder/AGENTS.md`. The
Host offers terminals only when `weave-holder` sits beside its own binary.

`scripts/update-hosts [--now] [--here | --hosts-only] [HOST...]` rebuilds the release here,
including `weave-holder` and [weave-runtime](../../compute/runtime/README.md), copies all three to `~/.local/bin`, and restarts the Host, then copies this
working tree to the hosts in `$WEAVE_HOSTS` over SSH, builds it there in `~/.cache/weave/build`,
installs rustup first if needed, and installs and restarts it there too. Named HOSTs are the only
ones it updates, this computer too with `--here`; `--hosts-only` leaves this one alone. The
installed `weave` is a copy, never a link into `target/release`, which the script replaces if it
finds one: launchd won't start a program in `~/Documents`, where this checkout may be, so `weave
daemon install` refuses one. A plain `cargo build --release` therefore leaves the installed weave
as it was. Use `scripts/update-hosts --here-only` for a local install with no remote updates.

`scripts/update-hosts --here-only --screens` adds `weave-screen` to this Mac. Future updates
include an already installed helper. Set `WEAVE_SIGNING_IDENTITY` to a named Apple Development
identity for stable macOS permission grants. Without an explicit identity, the installer can
reuse the installed helper's Apple Development identity. Installing does not ask for access.
`weave screens permissions` checks the running Host. Only an explicit local
`weave screens permissions --request` may prompt for Screen Recording and Accessibility.

## Debug artifacts

Keep only the latest debug build, which otherwise grows with every rebuild and can fill the
disk: run `scripts/sweep-build` when done building. It brings the debug build up to date
(`cargo build`, `cargo test --no-run`, `cargo clippy --all-targets`), then removes every debug
artifact those didn't use, with cargo-sweep (`cargo install cargo-sweep --locked`), and the
incremental caches of what went, which hold the same object files by hard links. Debug builds
carry line numbers only, and none for dependencies (`[profile.dev]` in `Cargo.toml`): full debug
info took 41 GB for one build of the tests, against 20 GB. `cargo clean --profile dev` and a
build still starts over. Leave `target/release` alone: `scripts/update-hosts` builds on it
incrementally, and plain `cargo clean` removes it; `sweep-build` leaves it as it is.

## Linux verification

The workspace also builds and passes its tests on Linux, x86_64 and aarch64 (WVE-116), where the
Host runs as a systemd user service. There's no CI, so check changes to platform code there, in
Docker on the context your instructions name (never assume local Docker), with the working tree piped in
and named volumes for the registry and `target/`; `--platform linux/arm64` runs the same on
aarch64 where the engine emulates it:

```bash
git ls-files -z -co --exclude-standard -- . ':!app' ':!trackpad' \
  | COPYFILE_DISABLE=1 tar --no-mac-metadata --no-xattrs --null -T - -czf - \
  | docker --context "${DOCKER_CONTEXT:?set the intended context}" run --rm -i --cpus 6 -e CARGO_TARGET_DIR=/target \
      -e WEAVE_GHOSTTY_CACHE=/target/ghostty \
      -v weave-linux-cargo:/usr/local/cargo/registry -v weave-linux-target:/target \
      rust:1.95-trixie sh -c 'apt-get update -qq && apt-get install -y -qq cmake clang git \
        && mkdir /src && tar xzf - -C /src && cd /src \
        && cargo test && cargo clippy --all-targets'
```

Under that emulation two WebSocket tests with 100–200 ms deadlines, `dispatcher/tests/devices.rs`'s
since WVE-197 moved them from the Host's, time out; for
aarch64 proper, a lima VM on Apple silicon runs natively (`limactl start --vm-type=vz
template:debian-13`, `LIMA_HOME` on the External disk and `.mounts=[]`, then the same commands
with `cargo test -j 3` in 6 GiB, and `limactl delete` after).

The service itself needs systemd as PID 1 and a login over SSH: an Ubuntu or Debian image with
`systemd`, `libpam-systemd`, `dbus-user-session` and `openssh-server`, run with
`--cgroupns=private --security-opt writable-cgroups=true --tmpfs /run --tmpfs /run/lock` (no
`--privileged`) and `/sbin/init`, then `ssh <user>@localhost weave daemon install` inside it.
