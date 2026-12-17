# Pinning Thread Templates

A Template is a reusable **request** for capabilities. Its revision names
one immutable definition. Personal Threads, Bots and approved Children
share the same catalog. Credentials, leases, queues, service Grants and
conversation data have no fields in a Template. Treat instructions as
ordinary text visible to the owner and model. Never put secrets there.

A minimal definition for the isolated deterministic Worker is

```json
{
  "instructions": "Explain risks in the selected file.",
  "provider": "faux",
  "modelId": "faux-1",
  "tools": ["weave_read", "weave_ask"],
  "environment": null,
  "compute": null,
  "requests": 3,
  "tokens": 1536
}
```

The exact provider and model must already be authorized on the placement.
A non-null Environment or Compute Profile must be available and must match
the selected launch. Each request has at most the turn's output budget
divided by the allowed requests, rounded down. The placement can set tighter
limits by refusing a selection. Editing the file on disk never edits a
published revision.

```sh
weave template create reviewer --file reviewer.json --key publish-first
weave template list
weave template show reviewer@1
weave thread create --template reviewer@1 --key first-review
weave bots add Scout --template reviewer@1
weave template revise reviewer@1 --file revised.json --key publish-second
weave thread inspect "$thread"
weave thread use-template "$thread" reviewer@2 --from reviewer@1 --key adopt-two
weave thread use-template "$thread" reviewer@1 --from reviewer@2 --key revert-two
```

Use `weave api describe template.create` and `weave api describe thread.useTemplate`
for the JSON forms. A publication key and its exact arguments recover
the same receipt. Revision is compare-and-set against the catalog head.
Creation fixes the initial revision in the same SQLite transaction as
the Thread reservation. Changing a Thread is an owner command with
an expected revision and generation. Omit `--from` for the first pin.
Check the Thread again if it has a running turn, approval or queued input.
Such a change is rejected immediately. No configuration change is queued.

Pi journals accepted pins alongside its private policy and receipt. Public
state shows the effective revision. A restart uses that pin even if the
directory's initial reservation is older. The model sees current instructions
and the intersection of allowed tools and live services. The tool dispatcher
checks the actual call as well. A Child defaults to its parent's pin. The
parent can request a narrower revision with `thread.create` after approval.
A pinned definition cannot resurrect a revoked service Grant.

The directory is shared by the local SQLite runtime and the Worker adapter.
Test with `node --test durable/test/templates.test.ts` and the real Dispatcher
Worker suite described in [durable](../../durable/README.md).
