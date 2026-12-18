# Host identity, join and carry

The Host's id and the Dispatcher it joined are `devices.json` (`devices.rs`, 0600). A Host whose
file still holds devices that paired with it before WVE-197 drops them when it loads it, and
notes `serveEntryLeft`; only then does `serve_entry.rs` touch Tailscale Serve, at startup
(`Daemon::remove_serve_entry`, which `weave daemon run` spawns) through `DaemonConfig::former_serve`
(`FormerServe`: the loopback address its entry forwarded to, and `weave_remote::access::Serve`,
the `tailscale` command or a test's), removing only the entry that forwards there, under the
computer's tailnet name, and forgetting the note once it's gone. One it can't remove, as where
only root may change Serve, it logs, and gives in `host/status` as `serveEntry` with the command
for the person (`sudo tailscale serve --https=<port> off`), looking again when a local client
asks for the status (`ServeEntry::recheck`). A Host in a new directory, as every test's and dev
Host's, never runs `tailscale`; tests give a fake `Serve` (`tests/joined.rs`).

The Dispatcher the Host joined (ADR 0030, WVE-194, spec `../docs/specs/wve-175-dispatcher.md`'s
Hosts) is `dispatcher.rs`: `dispatcher/join`, local only, takes a code `hosts/offer` gave there and
the Dispatcher's URL or, on its computer, its `hosts.sock` (`weave_host_client::remote::Opened`).
The Host proves a key of its own (`key.json`, `DeviceKey::kept`) in the first two requests
(`weave_remote::preamble`), keeps the Dispatcher's key in `devices.json` as the service it
joined (`Devices::join`, `leave`; taken at hello only on `Peer::Joined`, the connection the Host
opened, after `host/challenge` there) and where it is in `dispatcher.json`, then serves the
connection with `client::serve_joined` through `weave_remote::websocket::serve_rpc`. `keep` dials again with backoff (`DispatcherSettings`), and forgets the Dispatcher
when it closes with `CLOSE_REVOKED` or refuses the Host's key; `dispatcher/leave` closes with
`CLOSE_REVOKED` itself. A joined Host doesn't exit when idle, `host/status` names the Dispatcher,
and `Daemon::shutdown` closes the connection (`dispatcher::stop`); `resume_dispatcher` connects
again at startup. The tests are the Dispatcher's (`dispatcher/tests/joins.rs`), and what the Host
lets the Dispatcher do over the connection, against a fake one, `tests/joined.rs`.

The Dispatcher carries the person's devices' connections to the Host (ADR 0030, WVE-195; the
Host protocol's Connections the Dispatcher carries; feature `carry`). `dispatcher/carry`, which
`Connection::carry` takes only on `Peer::Joined` (it's in `FOR_SERVICES`), has
`dispatcher::carry` open another connection where the Host joined the Dispatcher, check its id at
`dispatcher/challenge`, present the token with `hosts/carry` and a nonce of its own, and check the
Dispatcher's signature of it (`carry_message`) against the key it kept when it joined
(`Devices::joined_signed`), closing the connection with `CLOSE_UNAUTHENTICATED` and serving
nothing when it's missing or wrong; then answer and serve it in a
task of its own (`serve_carried`, boxed as `websocket::serve` is, for the same cycle): the Host
protocol as `Peer::Carried { link, device }` (`client::serve_carried`), whose hello takes only
`Auth::Dispatcher` and gives the device the Dispatcher named, or a terminal's or a window's stream
(`terminals::stream::serve` or `screens::stream::serve` with the device, whose ticket it must be). A carried device is the
Dispatcher's: it isn't in `devices.json`, so revoking it is the Dispatcher's to do, by closing
its end. `Auth::Dispatcher` anywhere else is refused.

Close carried connections on leave, revocation, replacement or shutdown.
See [the Dispatcher handoff](../../dispatcher/docs/connections.md)
for the other end. Test against `dispatcher/tests/carry.rs` and
`dispatcher/tests/joins.rs` from the repository root.
