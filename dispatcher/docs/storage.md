# Credentials, machines and dotfiles

- `credentials.rs`, `store/credentials.rs` (ADR 0036, WVE-239): the person's credentials,
  behind the `credentials` feature. The thirteenth migration's `credential_key` holds the data
  key sealed under the key Argon2id makes from the passphrase, with the cost it was made at, and
  `credentials` each value sealed under the data key with XChaCha20-Poly1305, bound to its name
  and kind. `Credentials` holds the data key in memory from `unlock` until `lock` or the
  Dispatcher stops. On explicit local opt-in the systemd user manager retains a socket
  with the wrapping key across restarts (WVE-298, `credentials/restart.rs`). Lock must
  invalidate every copy. Test with `scripts/test-dispatcher-restart /path/to/weave`
  on a Linux user manager. The passphrase is never kept, and `Shared::unlock_credentials` makes the key
  off the async threads. Names and kinds are plain, so listing and removing work while locked;
  setting and `value` don't (`credentialsLocked`). `value` is for giving a Host a credential
  and is never answered to a client: the API has no method that returns one, and the two
  requests that carry a secret print without it. Never log a passphrase or a value, and never
  add one to a delivery, a journal or a trace. Tests pass a cheap `credential_cost`.

## Host access

The Dispatcher accepts token credentials. Keep provider keys separate.
While unlocked, `Credentials::for_host` selects Git tokens for Projects
with a location on that Host and a matching remote. Clear removed grants
when syncing. Never send a machine's provider token as a Git credential.

## Machine provisioning and dotfiles

- `machines.rs`, `machines/`, `store/machines.rs` (ADR 0036, WVE-238, WVE-239, feature
  `machines`): computers for Hosts, made in the cloud by the Dispatcher itself using provider
  tokens from its encrypted credential store. `Machines` / `DynMachines` is a provider of
  computers that knows nothing of Hosts (`machines/fly.rs`, Fly's Machines API; one app, a volume
  per machine at `/data`, only machines whose metadata says `made_by = weave` are listed or
  destroyed), behind `MachineBackend` on `DispatcherConfig` (`LiveBackend` in production; tests
  swap in a fake). The seventeenth migration's `machine_settings` table keeps non-secret settings
  (Fly app/org/region, default image, Tailscale OAuth client ID/tag, and the credential names
  holding the Fly API token and Tailscale OAuth client secret, `fly` and `tailscale` by default).
  `machines/config`, `machines/configure`, `machines/list`, `machines/launch`,
  `machines/update` and `machines/destroy` expose them on the Dispatcher API; `list`, `launch`,
  `update` and `destroy` require
  unlocked credentials (`credentialsLocked` while locked). `launch` checks the name, mints a
  single-use ephemeral Tailscale key when `tailscaleClientId` is set (`machines/tailscale.rs`),
  offers a join code, creates the machine, waits for its Host to connect, and destroys any machine whose Host never joins. The
  Dispatcher still runs no agents.
- `dotfiles.rs`, `store/dotfiles.rs` (ADR 0037, WVE-243, feature `dotfiles`): the person's
  terminal dotfiles repository, pulled into a bare mirror at `$WEAVE_DISPATCHER_DIR/dotfiles/repo.git`
  and synced incrementally to every connected Host (`dotfiles/plan`, `dotfiles/put`,
  `dotfiles/apply`). Migration 18 adds `dotfiles_settings` (repo, canonical remote, branch,
  optional `git_credential` referencing `credentials(name) ON DELETE SET NULL`,
  `poll_interval_secs`, last `commit_sha`, `fetched_at`, `fetch_error`) and `dotfiles_hosts`
  (per-Host mode override `auto|sync|local|off` and last reported sync state/conflicts). Private
  repositories authenticate via a short-lived private `GIT_ASKPASS` script fed the token from
  the unlocked credential store (never written to `.git/config`); while locked, remote fetches
  record a locked error while connecting Hosts still receive the cached snapshot from disk, and
  unlocking credentials wakes the background poller (`dotfiles::run` on `Clock`, checking `git
  ls-remote` on `poll_interval_secs`). Reads only git-tracked blobs & symlinks (`git ls-tree` +
  `git cat-file --batch`), skipping GNU Stow's root-level metadata defaults and `.DS_Store`.
  `dotfiles/status`, `dotfiles/set`, `dotfiles/clear`, `dotfiles/sync` and `dotfiles/setHost`
  expose it on the Dispatcher API; tests are in `tests/dotfiles.rs`.
