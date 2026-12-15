# Host protocol v4 and machine connections

Upgrade the app, CLI, Hosts and Dispatcher together. The Dispatcher also acts
as a Host client. A Host accepts `host/hello` only when the client's version
range includes 4. An older client receives `INCOMPATIBLE_PROTOCOL` with the
supported range in `data`. It remains unauthenticated.

The Dispatcher API and [Thread v2](wve-309-thread-v2.md) have independent
version numbers. The Dispatcher advertises `nativeThreadsV2`, `nativeDirectoryV1`
and `nativeTriggersV1` according to its configuration. Use the
[native operations](../../protocol/api/README.md) to create a Thread, send
a prompt, resolve approvals, replay history or address a Bot. Removing a
view leaves the Thread running.

## Machine messages

[weave-rpc](../../rpc/src/lib.rs) carries a single JSON-RPC 2.0 object per
line on Unix sockets and in-process streams, or per WebSocket text frame.
The signed remote connection preamble, device pairing and terminal and
screen streams retain their own framing and authentication rules.

- A request has a numeric or string ID. A reply echoes that ID and carries
  either `result` or `error`. Each direction owns its own request IDs.
- A notification has no ID and receives no reply. Unknown notifications
  are ignored. An unknown request gets `-32601` after access checks.
- Dropping an unanswered outgoing request sends `$/cancelRequest` with
  `params.id`. Cancellation is advisory. Disconnecting cancels connection
  tasks. Neither operation closes a native Thread.
- Handlers run in arrival order. A handler must enqueue its response or
  hand off work, then return. For a watch, enqueue the initial snapshot
  before releasing the lock that admits changes. A full outbound queue
  closes the connection so a client can reconnect and establish a new watch.

The [method tables](../../protocol/tests/schema.rs) generate the
[app bindings](../../app/src/host/protocol.ts). The Host no longer
advertises agent capabilities or accepts agent management, Thread
execution or client tool calls. Recorded conversations for renderer tests
use [local display types](../../app/src/chat/transcript-types.ts).
