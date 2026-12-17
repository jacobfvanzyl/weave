# A private Weave pilot on one Linux Computer

The Dispatcher serves paired devices. Its private v2 link goes to a single
Node 24 supervisor running Pi Durable. This process also serves authenticated
Applications on loopback. Both transports use the same per-Thread SQLite
journal. The Computer runs separately so restarting Pi leaves existing
Processes in place. Only an explicit stop ends a persistent Terminal.

## Boundaries

* Use a non-sensitive sample only. This build pins PandoFS's unencrypted
  development mode. All personal Threads without a home share the generated
  Python example. The pilot exposes no arbitrary directory picker. It has
  no grant for another Session. Detach a home to return to the sample.
* Login is Pi's ChatGPT device flow, separate from the Dispatcher credential
  store and any CLI login. Each model call sends the Thread's visible
  context and prior tool results to the provider. Each turn can make up to
  24 requests with a limit of 4,096 output tokens per request. Signing out
  stops future requests. An in-flight request may already be at the provider.
* The Computer is a permanent Linux x86-64 Host. It needs Bash, Python 3,
  bubblewrap with unprivileged namespace support, and the merged `/usr`
  layout. The launcher's private root contains read-only system programs,
  temporary storage and the sample mounted at `/work`. No external network,
  owner home, credential files or machine socket is mounted. Use a dedicated
  account for anything beyond this single-owner pilot. Resource limits
  apply to the whole Computer. This is a development sandbox.
* A new Application has no access until installed by the owner. On this
  installation it can get a read-only grant for the sample, a subset of
  native read tools and approved Client tools. No Computer or child
  delegation is available to it. Never give an Application the native
  link, paired device keys or subscription.

## Install

Use one private directory under `~/.local/share/weave/pilot`. Build from
the same checked-out commit for each step. Build the Rust release for the
target and run `npm ci --prefix durable` and `pandofs/build` with the
pinned private repository available. That last build requires Bun too.
Copy the following components with owner-only permissions.

| Destination | Source |
| --- | --- |
| `bin/` | `weave-compute-host` and `weave-holder` from the Rust release, plus `durable/platform/pilot-shell` with execute permission |
| `bin/` | `weave-import`, `weave-replica`, `pandofs` and `examples/tree_backend` from the same PandoFS build |
| `bin/` | `pandofs/dist/authority.mjs` and `pandofs/dist/pilot.mjs` |
| `bin/visual-preview/` | Optional [private preview helper](README.md#visual-preview). Without it Pi can still publish Visuals. |
| `durable/` | The TypeScript sources, package and lock file. Install runtime dependencies with `npm ci --omit=dev --ignore-scripts --prefix durable`. |
| `protocol/` | The `api`, `thread` and `compute` sources |

Before using personal state, exercise the assembled helpers with
`WEAVE_PILOT_BIN=/absolute/path/to/bin node --test durable/test/pilot.test.ts`
on the target. It creates a temporary sample, checks isolation, nonzero exit,
publication, a surviving Terminal and deduplicated input. Never point a test
at a person's Dispatcher or supply it a subscription.

The example units assume Node and Bun under `~/.local/bin`. On the server
run these commands from the installation directory in a private terminal.

```sh
umask 077
state="$HOME/.local/state/weave/pi"
node durable/platform/login.ts login "$state/login"
node durable/platform/pilot.ts init "$state" "$PWD/bin" 31411
install -m600 durable/platform/weave-{pi,pilot-compute}.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now weave-pilot-compute.service weave-pi.service
```

The login program displays a short-lived code in this terminal only.
Use `status` or `logout` with the same directory. Repeating `init` verifies
the existing configuration. Retain all state on uncertainty. The files,
replica journal, Process receipts and supervisor belong together.

Back up the active Dispatcher with SQLite's online backup API and preserve
the installed programs. Check active work and older Host protocol versions.
Install `$state/durable.json` with mode 0600 into the Dispatcher's private
directory **only if no link exists**. Install the matching protocol 4
Dispatcher and Host. Use a service restart so any remembered credential
unlock can survive. Both Pi endpoints bind only to 127.0.0.1. The native
link uses port 31411 and AG-UI uses 31412. Check `weave status --json`,
`weave thread ls` and `weave process ls` on another paired device. Verify
the intended Thread, request and original target before approving anything.

## Recovery

For a UI rollback turn off the device's AG-UI option. It shares the native
journal. A runtime restart should preserve a pending approval, its target,
and any active Process. Check the original receipt before retrying. A
Terminal can be reattached with `weave process attach ID`. Until all writers
are gone and outgoing changes are published, retain the Computer and both
replica directories.

To withdraw the pilot, inspect work from another device, let active work
finish, move the pilot's link out of the Dispatcher directory and restart
the Dispatcher. Keep the Pi data in place. Stop the Computer only when
there are no users or outstanding publications. To revert a Dispatcher
schema upgrade, stop the service, back up its **current** state and reconcile
new changes before restoring the pre-upgrade database with its matching
binaries and clients. Never mix restored databases with newer WAL files.
Existing ACP Bot schedules stay stored and inactive while a native
directory is configured. Recreate their desired behavior explicitly with
a native Bot and a reviewed prompt.
