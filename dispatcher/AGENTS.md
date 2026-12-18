# Weave Dispatcher

Read the [root guide](../AGENTS.md). The Dispatcher keeps Projects, paired
devices, joined Hosts and triggers. It routes native Thread work to Pi
Durable. Use `src/api.rs` for the current method and feature list and
`src/authority.rs` for Thread resolution. A machine capability cannot
establish Thread ownership.

## Verification

Run `cargo test -p weave-dispatcher` from the root. Use temporary state,
in-process Hosts, fake Serve, loopback providers and a controlled clock.
Wait for observed state, including the Host's view of its connection,
before disconnecting a relay. Exercise lost replies, reconnect and restart.
Run the Node and Worker suites for Thread changes. Test changes to
credential retention on a Linux user manager with the restart script
described in [storage](docs/storage.md).

## Routing and storage

- Resolve Bot names in `triggers.rs` when configuring a schedule or
  rule. Persist the native target and replay cursor before submission.
  Wake the worker after commit. Resume with the same Pi receipt key.
  Never deliver via a compute Host, even when the Thread has a home.
- Preserve schedule time zones, grace periods, catch-up limits, pause
  and overlap handling. Write occurrences atomically with deliveries.
  Recheck paused or expired work before sending.
- Append numbered SQLite migrations. Never change released migrations.
  Keep Project paths on their Hosts and enforce name, location and
  remote consistency transactionally. A Project can span Hosts.
- Read [pairing and carry](docs/connections.md) before changing devices,
  Host joins, revocation or streams. Verify peer identity and origin.
  Maintain bounded forwarding, close propagation and private sockets.
- Read [storage](docs/storage.md) for credentials, machine provisioning
  or dotfiles. Ordinary unlock is temporary. Retention until reboot is
  an explicit local choice. Lock invalidates every copy. Never log or
  return a secret, read vendor sign-ins or sync provider keys to Hosts.
- Keep APNs signing keys sealed separately. Recheck notification
  eligibility before sending. Keep review reasons out of listings and
  APNs URLs, headers and bodies out of logs. Record provider acceptance
  separately from device delivery.

## Ingress

`ingress.rs` handles private POSTs on the existing Serve listener and trusted Edge
receipts. `ingress/event.rs` authenticates bytes and normalizes events. Migration 23 in
`store/ingress.sql` binds each receipt to its delivery or inbox item. Check pause and
expiry again before sending. Never sync the per-rule signing keys to Hosts (WVE-146).

`edge.rs` (WVE-117) collects encrypted receipts over an outbound WebSocket. Migration
25 in `store/edge.sql` holds encrypted enrollment keys, public route versions and
last known queue health. Fence publication in the admission transaction. Run
`cargo test -p weave-dispatcher --test edge --test webhooks` and see [the Edge guide](../edge/README.md)
for the Worker and local round trip. Keep deployment separate from setup.

`github.rs` (WVE-283) uses the same receipt path to reconcile failed checks on a
configured branch. Migration 24 stores separately sealed grants, polling progress and
label leases. Keep tool arguments empty, verify caller, repository, check and revision,
and read provider state before retrying an uncertain label write. Use only a loopback
provider in tests.
