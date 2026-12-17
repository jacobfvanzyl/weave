# Local Thread authority and Applications

Run the private Dispatcher and the Node authority on the same machine.
`serveNative` listens on loopback and implements the same two-way challenge
as the Worker bridge. The Dispatcher owns device pairing. Paired clients
continue to use its directory and Thread routes. No Application receives
this key. Its external gateway opens a fresh Dispatcher view per request.

Use one service process per private platform directory. `directory.sqlite`
records identity, reservations, immutable definitions, installation policy
and shared usage. `threads/<id>/pi.sqlite` owns the actual conversation,
receipts, pending work and queue. Recover opened stores before listening.
Keep the whole directory together during a stopped-service backup. Restart
the authority to continue turns after an interruption. Never submit their
history as input.

## Owner control

Only the owner who runs the service has the installation interface.
`applications(store, resources)` requires an independent live resource
policy. Its `install` method validates an explicit installation, then rotates
the bearer and persists its digest. It returns the secret once. Keep it
in the Application backend, out of viewer bundles and logs. The optional
second argument is the previous installation version. Stale changes fail.
`inspect` exposes the owner configuration and usage without credentials.

Each Binding selects an exact Template, a Working Tree or none, optional
Environment and Compute Profile, allowed Agent tools, delegation and a
subset of Application actions. Both capability checks and service Grants
must permit use. A Thread's effective Template and Application identity
are visible via `weave thread inspect`. A person may decide a pending tool
request. Opening the Thread does not change the Agent's scope. Home and
Template changes on dedicated Threads are denied.

The account-wide limits in an installation cover **all its Threads and
Children**. Each creation and each model attempt reserves allowance
before use. Output is charged at the maximum requested size, even if the
provider returns less. An uncertain request consumes its reservation.
Use provider statements for actual billed usage.
Restart and replacement retain usage. To add capacity, explicitly raise
the total. A replacement revokes the previous version, closes its streams
and withdraws queued inputs and pending decisions. It cannot silently move
a Thread or its pending actions to a new tree. Running effects must settle
or reconcile. The owner keeps the history after disable or replacement.

## Application client

Use the [SDK](../ag-ui/README.md) with an Application bearer. The owner
gateway's private development bearer is separate.

```ts
const app = weave({ origin, token });
const { threadId } = await app.create("review", uniqueCreationKey);
const thread = app.thread(threadId);
await thread.connectAgent();
```

The only creation input to `POST /v1/threads` is a Binding name and a
caller-chosen idempotency key. Keep the exact key across uncertain replies.
Use a new key for a new Thread. Decisions require a paired owner client.
A failed or revoked grant never falls back to a personal Thread, another
Application, a different Binding or the owner's personal rights.

The application host currently uses local SQLite. The same protocol,
Template directory, delegation and native Thread loop also run under
workerd. The deterministic Worker is a test placement. To run the local integration suite, build the CLI
and set `WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave"` for
`node --test durable/test/applications.test.ts`.
