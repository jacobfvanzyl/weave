# Register a Mac or Linux Computer

A paired owner can add a machine account to the cloud Dispatcher. Files,
chat and managed execution continue when that account goes offline.
The outbound connector needs no inbound port, Host join or device pairing
on that computer. It can coexist with the existing Host and Holder.
A [synced folder](../../cloud/README.md) alone grants no shell access.

**Only use accounts and code you trust.** Commands run as the Unix user
who installed the service. The working directory, HOME and environment
are separate, but a shell can read the account's other accessible files,
keys, services and Project directories. A paired device can authorize
execution. Use a dedicated OS account when this access is too broad.
The connector never uploads login files or signing credentials as part
of setup. Do not give an external connection automatic approval on an
account you would not trust it to use directly.

## Enable one Computer

Install matching `weave` and `weave-holder` binaries together outside
protected folders. The machine needs Bash and system Python 3. On the
Mac choose the developer tools you intend to use before registration.
Choose a distinct lowercase ID for each machine. Run this on the target.

```sh
weave compute prepare macbook --url https://YOUR-WEAVE-ORIGIN
```

This prints public JSON. Review the origin, ID, OS, architecture, tools
and public key. Pass only this JSON to the following command on a paired
device. Verify the key against the one printed on the target. The local
private key stays under `$XDG_STATE_HOME/weave/computer`, defaulting to
`~/.local/state/weave/computer`. A separate Dispatcher login is unnecessary.

```sh
weave compute register --allow-local-account < registration.json
weave compute status
```

Then on the target use `weave compute serve` in the foreground, or
`weave compute install` for the current user's login service. This adds
the launchd job `local.weave.computer` or the systemd user service
`weave-computer.service`. It leaves existing Host and Dispatcher services,
login settings and pairings alone. Use the same state directory and OS
account for preparation and service installation. On Linux, the service
lifetime follows the existing user manager and its lingering settings.

`weave compute status --json` on a paired device reports connectivity,
including the last authenticated handshake. The Host signs the exact
origin, ID and capabilities with its own P-256 key. A short time window
and one-use nonce protect the handshake. Only the designated Compute
object accepts it. Requests carry a new correlation ID on that particular
connection. A lost acknowledgement is never permission to repeat a command.
Use `weave compute reconnect macbook` to replace that connection while
preserving the service, running processes and terminals.

## Choose and review work

Use **Home → Computers** or `weave compute list`. Choose the exact registered
ID. Pi can request the Computer by name, or you can pin it in **Thread
resources**. Opening Computers does not start a shell.

```sh
weave compute list
weave compute exec macbook -- uname -sm
weave compute exec homelab --tree "$project" -- make test
```

Install the matching `weave-holder` beside the connector binary on both
platforms. For a PTY command it waits until the connector has subscribed
to output and exit events. This also covers commands that exit immediately.
If the observer never arrives the helper gives up after 30 seconds without
running the program. Existing interactive sessions keep their original holder.

The local OS account has no CPU or memory quota enforced by Weave. Its own
commands have no default deadline. [External connections](../mcp/README.md)
retain their command limits and approval policy. Only a trusted personal
link grants access across all Projects and Computers. A registered
Computer must still be available and match the original grant. A busy
Computer can queue work. Weave never moves it to a different machine.

Each Computer keeps a separate private directory for each Project. One
command owns its checkout until exit, including an interactive Terminal.
An approved launch verifies the materialized files against the approved
revision immediately before executing. Project files use the same
local-only rules as the Sprite. Build caches and ignored files stay on
that Computer. The directory survives release. These are execution
checkouts, separate from the Mac's opt-in continuous folder sync.
Changes publish on confirmed exit, including nonzero exits. Review both
the exit status and publication. A concurrent save can leave a stopped
command in conflict. The operator's `computer-rescue` and
`computer-keep-both` actions work from the verified stopped snapshot
even without a Fly assignment. Check the pending digest before choosing
either. Keep both preserves the other version under `Recovered-…/files/`.

Leave the directory and state in place on doubt. After an interrupted checkout,
a new approval can reuse fully installed files if the fresh scan matches
the exact approved manifest, including executable flags. An unexplained
idle change, a partial transfer without a checkpoint or a missing exit
proof can require manual reconciliation. Do not restart the connector
process to repair a network outage. A fresh connector cannot prove that
a previously running program or its descendants stopped from a missing
connection. Check the OS and preserve local files before recovery.

## Remove access

Check active work and publication first. Stop commands explicitly and
wait for their final file outcomes. Revoke affected external grants.
Use the key printed by `weave compute status` on the paired device.

```sh
weave compute unregister macbook --public-key "$public_key"
```

This disconnects the Host and retires the ID and key. It does not kill
a program already executing locally. On the target, run
`weave compute disable` to remove its login job. Private keys, checkouts
and the previous Host join are retained. A replacement installation
needs a new identity and new grants. Never reuse an old ID for a
different machine.
