# Brokered Connections (WVE-323)

A trusted service configures a Connection with an account selector and
the name of its broker. Only the broker has the credential. A Grant ties
one permission to a caller. For Pi, use the Thread ID from the service
factory. The model cannot supply that ID, select another account or
replace the broker. Neither interface looks up a vendor login.

`Access.issue` snapshots the Connection and Grant and computes an opaque
reference over both definitions, including their versions. Its required
`current` callback checks the original pair against live policy. Reject
stale or revoked pairs, including superseded versions. A failed policy
lookup denies access. A reference in an approval or receipt grants no
access by itself. A Session move leaves the original target in place.
A new target or account requires a fresh proposal.

## Service tools without compute

Supply `mcpService(caller, grants, brokers)` to the [native service
factory](../native/README.md). A broker returns an initialized, authenticated
MCP peer for the selected Connection. It owns negotiation, transport and
credential handling. It must independently enforce the Grant, honor aborts
and implement `safe` to reject results containing private data. The broker
is trusted code. Text filtering alone cannot isolate an untrusted server.

Weave uses MCP [tool discovery and calls](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)
on that peer. Every page must succeed. Weave accepts only owner-configured
tools with an exact input schema, a closed top-level object and a unique
`mcp_` alias. The model receives the approved description and public
properties. Weave inserts fixed strings such as the project ID at dispatch.
Pi asks for approval even if the remote server claims a tool is read-only.

Before sending a call, Weave reopens the original broker, checks the
catalog again and rechecks the Grant. A revoked tool disappears on the
next model request. Reopen the Thread to discover new tools. There is no
automatic account fallback. Only bounded, approved text reaches Pi.
A transport error after dispatch ends the turn with an unknown outcome.
A started call with no receipt cannot be replayed safely.

The [integration tests](../test/connections.test.ts) use two loopback
JSON-RPC peers with synthetic credentials. The [Worker test](../worker/native-restart.ts)
uses the same Pi service with a deterministic peer across workerd restarts.
Neither path configures a real account.

## Git from an approved shell

The trusted service chooses one repository, one Computer and one Working
Tree. Use a canonical HTTPS URL ending in `.git` with a lower-case host,
no user information, query, escapes or port. The approval describes the
repository and whether it allows pushes. A push Grant covers every ref
the upstream account can write. Use a fetch-only Grant unless the person
has explicitly authorized that scope.

```ts
const access = await Access.issue(connection, {
  id: "source",
  version: "1",
  caller: threadId,
  connection: connection.id,
  permission: {
    kind: "git",
    tree: placement.tree,
    computer: placement.computer.id,
    repository: "https://git.example.invalid/team/fixture.git",
    push: false,
  },
}, current);
const git = gitAccess(threadId, access, brokers);
const provider = new HostProvider({ ...options, placement, connector, git });
const compute = shellService(provider, policy);
```

Return `compute` from the native service factory. Pi still proposes
`weave_shell`. A command can run `git clone https://git.example.invalid/team/fixture.git`,
then `git fetch origin` and, with permission, `git push origin main`.
The checkout stores the original credential-free URL. The same option
works with the [Docker provider](../../protocol/compute/README.md#disposable-docker-computers-wve-327)
when the image contains Git. Background processes, terminals, setup,
Sprites, Git LFS and unrelated URLs receive no broker transport.

The Host sets [a URL rewrite](https://git-scm.com/docs/git-config#Documentation/git-config.txt-urlltbasegtinsteadOf)
and [a private SSH command](https://git-scm.com/docs/git#Documentation/git.txt-GITSSHCOMMAND)
for the foreground command alone. The helper verifies the entire rewritten
path and pack verb, including any suffix left by Git's prefix match. It
talks to the Host over a Unix socket. No SSH server or credential helper
runs in the checkout. The Host checks the helper's user and live process
group. The provider uses a separate private connector per pack, including
inside a container with networking disabled.

The [broker](git.ts) opens only the repository and account named by the
original Grant, checks the live policy independently and owns upstream
authentication. Only Git protocol bytes cross the relay. Keep HTTP headers,
credentials and diagnostic output at the broker. Trust the upstream to
return safe pack data and sideband messages. The adapter must honor aborts,
close both streams, and confirm a push only after receiving a complete
upstream reply. No production broker or vendor login is configured here.

The provider records an unconfirmed mutation **before** forwarding any
push bytes. On revocation or disconnect it stops the relay. A lost reply
leaves that marker set even if the shell exits successfully. Weave still
publishes local edits, reports an unknown result and stops the turn. Check
the upstream refs before deciding how to proceed. Recovery never resends
a command or pack.

### Isolation and verification

Use a dedicated Host state directory, replica, installation and provider
database for each scope. Both the Host and the provider reject a change
of caller, Connection or Grant on reuse. A permanent Host runs trusted
code with its Unix account's filesystem access. Use separate OS accounts
or isolated containers and separate writable roots for incompatible
workloads. A process group check does not sandbox hostile local code.

The [Git tests](../test/git.test.ts) use real Git pack programs, disposable
bare repositories and synthetic accounts. From the repository root run

```sh
cargo build --locked -p weave-host --bin weave-compute-host
WEAVE_TEST_COMPUTE_HOST="$PWD/target/debug/weave-compute-host" \
  node --test durable/test/connections.test.ts durable/test/git.test.ts
```

The [PandoFS integration test](../../pandofs/test.ts) verifies publication
of cloned files, local-only Git state and a fetch after reconnect. This
does not coordinate commits or index changes across Computers.
