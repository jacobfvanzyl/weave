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

## Visual preview

The optional `html_preview` tool runs a local copy of the app's fixed viewer
for the personal pilot. Install it as the account that runs Pi. Use the
absolute private bin directory passed to `pilot.ts`, a locally installed
Node executable and a compatible Chromium with working process isolation.

```sh
cd app
bun scripts/visual-preview/install.ts --bin "$bin" --node "$node" --browser "$chromium"
WEAVE_PREVIEW_BIN="$bin" "$node" --test --test-name-pattern='optional private preview' ../durable/test/publications.test.ts
```

This installs the frame, helper and bundled Playwright driver. Browser and
Node executables stay in place. Refresh the helper when updating the viewer.
Restart the idle pilot after installation. Keep these files outside Working
Trees and away from shell users. Never disable Chromium sandboxing.

Each call runs in a fresh profile. The agent can inspect a PNG, dimensions
and warnings at compact and wide sizes before calling `html_render` with the
checked digest. Previews remain private. Publication requires no browser.
If the helper is absent the pilot omits preview. Other runtimes must
supply their own preview capability to offer the tool.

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

## Reviewed distribution

Share only [the reference author document](../examples/review.manifest.json)
or the output of `exportManifest` in [manifests.ts](manifests.ts). A
`weave.application.v1` document suggests instructions, model, tool definitions,
actions, delegation and limits. It requests resource **kinds**. A developer
cannot choose a local file, run a setup script or include a credential field.
Review instructions and descriptions as untrusted text and never put secrets
in them. Only distribute a document from a source you trust. A release
number and digest identify content, they do not authenticate its author.

The pilot exposes owner operations inside the private service directory on
a mode 0600 Unix socket. They are unavailable to paired devices, Application
bearers and pilot commands. Run the following as the service owner from the
installed root with `state` set to the private pilot directory and `tree`
set to the chosen non-sensitive sample tree ID. Keep the proposal and the
review private. These two commands create a proposal and review it.

```sh
umask 077
jq --arg t "$tree" '{kind:"review",manifest:.,choices:{bindings:[
  {name:"review",tree:$t,environment:null,compute:null,template:{kind:"accept"}}
]}}' durable/examples/review.manifest.json > proposal.json
node durable/platform/application.ts "$state" preview proposal.json
```

Review every effective field, including the full prompt, the model, cumulative
and per-turn limits, the selected tree, every Client tool's scope, shared
results and approval behavior. Optional `choices.budget` and per-Binding
`actions`, `children` and `clients` replace the suggested values. To customize
a Template supply `{"kind":"customize","definition":…}` with the complete
suggested shape. To use an existing one supply `{"kind":"replace","id":"my-review@2"}`.
Every Binding needs explicit resource IDs or null. Rejected proposals make
no changes. A version or usage change during review requires a new preview.

Only when satisfied, copy the approval digest from that specific preview
into `approval`. Choose a **new** file in a private directory for the backend.

```sh
node durable/platform/application.ts "$state" install proposal.json "$approval" "$backend_key_file"
node durable/platform/application.ts "$state" inspect reviewer
```

Installation atomically stores immutable Templates, configuration and the
credential digest. Only the new file receives the bearer. If a response is
lost or the file write fails, inspect the installed version. Disable it if
in doubt. Review again to rotate, using a fresh file. Never automate
acceptance of a downloaded manifest.

An upgrade requires a higher release for changed author content. The same
release may be customized again. The preview shows the effective changes by
Binding and the current usage. For rollback use the same preview and install
commands with a private proposal such as
`{"kind":"rollback","id":"reviewer","version":1}`. The service rechecks
Grants, installs a new version and preserves usage, pinned Threads and history.
Neither reinstall nor rollback revives a prior credential. To withdraw
access, pass the current **installation** number (not the author release).

```sh
node durable/platform/application.ts "$state" disable reviewer "$version"
node durable/platform/application.ts "$state" uninstall reviewer "$version" retainHistory
```

Uninstall records removal and revokes access. The only supported retention
choice preserves the owner's conversations, immutable settings and receipts.
It never deletes files or shared resources. No manifest operation can remove
history or grant its contents to a replacement installation.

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
