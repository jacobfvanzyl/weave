# A local Thread viewer over Rex

Run the terminal Block on the Mac to keep the editor and drafts available
during an outage. Use the existing cloud Rex host over its **owner-only
Tailscale Serve** endpoint. This setup needs no second Rex server and
publishes no network listener for Weave Agent. The cloud service owns the
Thread even when no Block or Session exists.

## Components

- [ThreadSession](session.ts) consumes complete batches from the shared
  [AG-UI Transcript](../ag-ui/transcript.ts). It handles command targeting,
  interruptions, receipts, connection loss and draft recovery.
  [History](history.ts) groups public entries into conversation and Activity.
  A graphical Block can use both with its own controls, route and draft store.
- [The Pi TUI](tui.ts) owns terminal layout, input and presentation.
  [The private client](client.ts) supplies the same native v2 attachment
  to the line client and the full-screen view. Creation, listing, private
  review, Activity details and receipt reads stay on the owner connection.
  Pi Durable executes tools, enforces the saved grant and recovers work.
- [The Rex adapter](rex.ts) pins a Rex server and forwards a private Unix
  socket in a dedicated Session with no windows. Launchd supervises that
  forward independently of visible Sessions. Every client verifies the
  installation ID on the connected stream before attaching or creating work.
  IDs help detect misrouting. Access control depends on the authenticated
  Rex route, both accounts and private filesystem permissions.

## Prepare the cloud end

Install the [Agent service](README.md#install-and-operate) as its owner.
Use a trusted path on that computer to read `weave-agent status --json`.
Record its `owner` UUID. Check the saved Rex host from the Mac with
`rex hosts check HOST` and verify `host_id` from
`rex --autostart=false -S HOST api call server.status` against the cloud
server. Use its actual HTTPS tailnet endpoint in the profile below.

If Rex runs as the service owner, forward directly to the absolute path of
the service's private `agent.sock`. For **different accounts** the optional
[relay](weave-agent-relay.service) is appropriate only when the Rex owner
already has permission to act as the Agent owner. It grants that account
full access to the Agent socket. It requires systemd, OpenBSD netcat and
existing noninteractive sudo access to that exact command. Keep the Agent
directory private. Do not relax socket permissions or add a network bind.

Install the unit in the Rex account's `~/.config/systemd/user`. Put the
following two settings in its private `~/.config/weave-agent-relay` file,
using the actual service account and socket.

```sh
AGENT_USER=agent
AGENT_SOCKET=/home/agent/.local/state/weave-agent/agent.sock
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now weave-agent-relay.service
printf '%s\n' "$XDG_RUNTIME_DIR/weave-agent-relay/agent.sock"
```

Use the printed absolute path as `remote`. The relay passes each connection
to the owner's socket with fixed arguments. It never interprets a request.

## Install the Mac viewer

Use a short directory outside the checkout with mode 0700. Save
`route.json` there with mode 0600. Use actual absolute paths and identifiers.
Generate `session` once with `uuidgen` for this private forward.

```json
{
  "rex": "/Users/me/.local/bin/rex",
  "server": "https://computer.example.ts.net:8443",
  "host": "REX_SERVER_HOST_UUID",
  "owner": "AGENT_INSTALLATION_UUID",
  "session": "NEW_TUNNEL_UUID",
  "location": "computer",
  "remote": "/run/user/1000/weave-agent-relay/agent.sock"
}
```

From this repository with Node 24 or newer and the locked dependencies in
`durable`, build and check the viewer. The bundle excludes the model,
sign-in, workspace and service implementations. The installer waits up to
30 seconds for the forward and checks the pinned installation with a
read-only status request. If verification fails, the supervisor stays
installed. Check the endpoint, IDs and services before opening a Thread.

```sh
route="$HOME/.local/state/weave-rex/route"
durable/agent/install-viewer "$route"
node "$route/viewer.mjs" status "$route"
node "$route/viewer.mjs" list "$route"
node "$route/viewer.mjs" attach "$route" THREAD_ID "Project name"
```

For a launcher, run the attach command in a **local** Rex terminal Block
with separate arguments. Only register a resume command for an existing
Thread ID. If a wrapper reports its own command with OSC 7577, keep that
wrapper running while it waits for the viewer. Replacing it with Node
causes Rex to distrust the record because the executable changed. Check
the selected record on a disposable server with session restoration on.
Keep shell, files and repository views on the checkout computer.
For creation the viewer accepts `new ROUTE REMOTE_CHECKOUT EFFORT MODE`
and prints the Thread ID. Modes are `yolo`, `review` and `read-only`.
If the creation reply is lost, refresh the catalogue before deciding
whether to create another Thread.

The default job is `local.weave.agent-forward`. A changed Rex host or
installation ID needs deliberate verification. Do not automatically adopt
a replacement or switch to another account. To stop the route, boot out
the job and remove its plist if retiring it. This leaves the Agent running.

```sh
launchctl bootout "gui/$(id -u)/local.weave.agent-forward"
```

A normal stop closes the forward. Retain the private drafts and profile for
reattachment. If retiring a separate relay, disable that user unit only
after its clients have detached. Leave all other Rex Sessions intact.
