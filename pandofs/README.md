# PandoFS Working Trees (WVE-322)

This opt-in adapter connects the [compute contract](../protocol/compute/README.md)
to PandoFS at `557df69bfe294487ada5100121f2f2c396f946d8`. Use synthetic
fixtures only. This preview requires `--unencrypted-dev`. It does not select
a storage service for installed Weave, import Git projects or change Pi's
`weave_shell` arguments.

## Run the integration tests

From the Weave root, with the normal Rust and durable development tools,
Node 24, Bun, jq and SSH access to the private PandoFS repository:

```sh
npm ci --prefix durable
cargo build -p weave-host
pandofs/build --test
```

The separate Cargo workspace keeps the private dependency out of default
builds. The script resolves the SDK, service and native tools from the same
locked checkout. Without `--test` it builds the trusted `weave-replica`
helper and `dist/index.mjs` only. The tests start a loopback development
service and a private Host in temporary directories. No installed daemon,
cloud account or personal project is needed.

## Using the adapter

See [the fixture](test.ts) for a complete example.

1. Give `WorkingTree` a scoped `TreeClient` and private SQLite database.
   Use one database per authority. The adapter indexes accepted revisions
   in order, starting at 1, so existing numeric approvals resolve to exact
   PandoFS IDs. Use `head()`, `read(position, path)` and
   `edit(position, path, bytes, operation)` without a Computer. The grant
   needs history and stat access in addition to the requested operations.
   Reads verify up to 8 MiB. Replacement patches accept up to 256 KiB.
   Retry an edit with the original operation, position and bytes.
2. Only when compute is needed, have one trusted supervisor on the target
   machine call `PandoReplica.attach(config)`. Use the same local repository
   the service uses, an absolute helper path and a fresh private state
   path. PandoFS creates a sibling named `work`. Keep the store, SQLite
   database and Host state outside it. Persist `attachment` before launch.
   Serve its directory with `weave-compute-host`. Pass the replica,
   connector, placement and database to `HostProvider`. Do not run an
   independent watcher, sync or second supervisor against this attachment.
3. Pass the provider to `commands`. The provider reconciles local edits
   and checks the approved revision again before launch. A local save or
   remote advance can require fresh approval. The supervisor persists a
   writer reservation before dispatch. The Host checks the directory's
   device and inode. Its private home and XDG cache survive between commands.
4. Use `provider.checkpoint(handle)` for outgoing changes during a run.
   Incoming changes wait until the process group exits, including on
   cancellation or a nonzero exit. Final publication captures edits,
   reconciles the queue and checks the publication receipt. A permanent
   attachment stays available. A disposable attachment uses the same
   writable reservation for one job and requires verified detachment
   before disposal. Weave never automatically deletes its files.
5. After a supervisor restart, reopen the same database, Host and
   `new PandoReplica(config, savedAttachment)`. Reconcile by operation key
   and retry publication only. Preserve the directory, journal and receipts
   if the store is offline, a conflict remains or evidence is missing.
   A lost launch or detach acknowledgement without proof requires manual
   reconciliation. Never infer success from a path or rerun a command.

## Boundaries

Both attachment lifetimes currently use a permanent Mac or Linux Host.
Only trusted commands and background jobs that stay in their POSIX process
group are supported. Processes can access the account's files. This is
not isolation for untrusted code or processes that daemonize. Terminals
are refused because the Host cannot prove all writers have stopped.
Managed Docker and Sprites need a trusted replica supervisor outside the
workload and still use simulated attachments. Git import and project
policy remain in WVE-293. Encryption remains in WVE-328.
