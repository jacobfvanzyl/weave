# Paired AG-UI in the Weave app

The installed pilot uses the existing private Dispatcher and an independent
Pi Durable service on the same machine. See the [Linux installation and
rollback guide](../../durable/platform/PILOT.md). Ask Pi about the provided
sample only. Files and command output can reach the chosen model.

## Try it

1. Open Threads and choose **New**. Leave the home empty for the sample.
   Ask Pi to read README.md and run `python3 -B -m unittest`.
2. Check the proposed command, Computer and revision. Sleep the first
   device or leave that view. On the other device refresh Threads and
   select the same ID. A new device shows the last seven characters until
   it has seen that conversation. A link of the form
   `weave://thread/native/<thread-id>` opens the view through pairing.
3. Allow the request. Tap the Process link to check the exit code,
   publication and output. Close the view and return to the first device.
   Both devices should show one answer and one Process. A pending question
   follows the same path. Never repeat an effect to reconstruct a reply.
4. To compare interactions, switch **Settings → Connections → AG-UI for
   Threads** on one device. Open another Thread and return, or restart the
   app. Already open views keep their current setting so an outstanding
   decision or retry cannot be replaced by a settings change.

## How it works

The paired SDK entry point [PairedAgent](../../durable/ag-ui/paired.ts)
takes the same public frames as the gateway. Paired devices already have
a signed connection to the Dispatcher. They need neither a separate HTTP
endpoint nor an Application credential. They validate frames before
projection and show AG-UI messages and interrupts with the native Process
links, results and outcomes. Partial text replaces the live draft. A
dropped batch replays from the last complete state.

The first prompt and a resumed interrupt use the gateway's AG-UI input
parser and command mapping. Queue, steer and cancel use the shared control
mapping. The app retains the exact prepared command for explicit retry,
only in the same generation. The same original interrupt determines the
answer key across devices. A native caller may use another key, but Pi
still accepts only one decision. Management, file publication, Process
and Terminal control stay native. The Agent never sees which UI is active.

## Rich replies

Both settings feed the same inline conversation. The paired adapter keeps
the source entry cursor for each message. Text-only AG-UI consumers get a
readable conclusion even if a publication has no matching assistant reply.
When the selected caption matches the adjacent reply, the app shows the
text once. The app uses the native owner connection
for [private resources](wve-309-thread-v2.md#private-resources), including
multipart input, file review, Visual history and attached media. A third-party
AG-UI client receives no new resource capability. Opening the same Thread
in a Block uses the same checks.

## Builds and validation

A stock build keeps the native view by default. For the two pilot builds
use `VITE_WEAVE_AG_UI_PILOT=1` when running `bun run mac:install --open`
and `bun run ios:build` in `app/`. Use the project's normal personal signing
configuration. Verify the signed app and launch on the intended device
with `bun run ios:install --device <udid>`. Existing local preferences take
precedence on update.

* Run the app suite including `native.host.test.ts` with the workspace
  debug tools, the Computer helper, Node and the Worker dependencies
  installed. The paired test uses two independent device keys, an isolated
  Dispatcher and deterministic Pi. Compare the journal after reconnect.
* Run `bun run ui:check --flow paired` and repeat with `--browser webkit`.
  Both paths must answer the same proposal and publish one follow-up.
  The `native` flow checks the original target across a home move.
* Run `bun scripts/measure-thread.ts` to compare 750-entry replay and
  100 draft updates. It measures parsing and view publication in process.
  Network latency, model time, device rendering and suspension require
  separate checks.
* Keep the native option until real-device handoff and recovery, including
  the phone, are confirmed. A successful install, handshake or simulated
  viewport alone cannot verify physical controls.
