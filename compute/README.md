# Compute

Compute owns named machines, command admission, leases, history, replay,
cancellation and reconciliation. An embedding supplies its own caller,
approval policy and optional directory adapter. Machine IDs and command
handles are references. Neither conveys permission.

Run `npm ci --ignore-scripts`, `npm run build` and `npm test` here.
`npm pack` produces an independently installable ES module with declarations.
Use Node 22.19 or newer. The root export contains the controller and contracts.
The Node entry adds SQLite and native transports. The cloud entry adapts
a Durable Object's SQLite transaction boundary. Keep one controller for
each pool and a private receipt database for each installation and directory.
Persist those databases outside all working directories.

The [contract](contract/) owns the wire shapes and the request schemas.
Weave embeds these in its public catalog and generated Rust types. The
private operation names and fingerprints remain stable for stored approvals.
[Embedding details](../durable/processes/README.md) and [provider
requirements](../protocol/compute/README.md) describe the existing service.
