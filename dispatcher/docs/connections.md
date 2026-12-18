# Pairing and carried connections

- `joins.rs` (WVE-194): a Host's own connection, on the WebSocket with `weave-dispatcher-host` or
  over `hosts.sock` on this computer (`serve_socket`): its `dispatcher/challenge` and
  `hosts/connect`, read before the SDK takes the connection (`weave_remote::preamble`), joining
  with a live code (`Joins`) or proving the key it joined with (`Shared::admit`), then handed to a
  new `Link` in place of any the Host had (`Shared::arrived`).
- `carry.rs` (WVE-195, ADR 0030): the person's devices' connections carried to their Hosts. A
  device asks on the WebSocket with `weave-dispatcher-carry` (`device`: its challenge, hello and
  `hosts/open`, read with `weave_remote::preamble`), or on the socket after a hello there, which
  `api::local` answers itself to see what follows it (`carry::local`, one line a message, the
  device `local` named after the computer). `open` asks the Host's link `dispatcher/carry` with a
  token (`Carries::expect`, which keeps the Host it's for) and waits for the Host's own
  connection: `joins.rs` answers its `hosts/carry` with the Dispatcher's signature of the Host's
  nonce (`carry_message`), which proves its key there, and hands it over (`Carries::arrive`); a Host the link isn't connected to answers
  `host_unavailable` with `hosts/list`'s status and why. `splice` passes frames between the two
  `Side`s unread: a writer per side with its own pings, a bounded channel each way so a side is
  read no faster than the other takes it, and either side's close passed on, after what it sent
  before it. A terminal's or a Screen Block's stream (`stream: "terminal"` or `"screen"`,
  WVE-276) goes through the same way, on the WebSocket only. The hello says `carry_screens`.
  A stalled WebSocket write ends the splice after five seconds for a screen or two ping
  intervals (at least five seconds) otherwise. Join each writer once, even when one fails.
  Each carried connection is in `Carries::live` by Host, which `remove_host` and a Host leaving
  close (`close_host`), and among its device's connections in `Devices`, so revoking
  closes it with `CLOSE_REVOKED`.
- `devices.rs`, `store/devices.rs` (WVE-176): the person's devices paired with it, the only
  program they pair with since Hosts stopped taking them (WVE-197), which `weave pair` and `weave
  devices` manage on its computer: offers and live connections in memory
  (`weave_remote::pairing`), the devices and the
  Dispatcher's own id (`identity`) in SQLite. The WebSocket is `weave-remote`'s, turned on by
  `devices/offer` and `hosts/offer` and kept on while a device is paired or a Host joined over
  it (`DispatcherConfig::remote`, loopback 7342 with its own Tailscale Serve entry as `weave
  dispatcher run` sets it, or where its `--listen` and `--url` say, a URL leaving Serve alone,
  as the app's dev Dispatcher has it; none in tests unless they give a fake Serve), and off with
  the last revoke or removal (`api::stop_if_unused`). It asks for `weave-dispatcher`, so a
  client asking for anything else fails at the upgrade.

Its key (`key.json`) is `DeviceKey::kept`, in the Secure Enclave
on a Mac that has one, otherwise in the file (0600). It proves it to Hosts at `host/hello`, and
they learn it when they join.
