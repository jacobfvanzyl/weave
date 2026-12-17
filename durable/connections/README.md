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
