# Compute provider contract (WVE-318)

[TypeScript](index.ts) defines the internal interface a Weave execution
provider implements. The Thread wire format is unchanged. A provider owns
the mapping to its native process IDs and transport. A caller must verify
identity and permissions before passing a handle or request to a provider.
Possession of a handle alone grants no access.

## One operation

1. Resolve a logical Computer, versioned Environment, Compute Profile,
   Working Tree, exact acknowledged revision, relative directory and program
   before approval. Save the binding with the request key. Keep provider
   credentials out of that binding. Resolution and file access acquire nothing.
2. Revalidate the original grant, acquire a lease for the operation, prepare
   the Environment and attach the approved revision. A second compatible
   lease can share the Computer. Providers must enforce filesystem containment
   on the machine, including symlink traversal.
3. Recheck the revision at spawn. Bind at most one process to a key. Reject
   changed requests that reuse a key. Raise SpawnRefused only when certain no
   process started. After an ambiguous dispatch, reconcile the original key.
   If no receipt exists, stop with an unknown result and retain the lease.
4. Observe from cursor zero and pass the returned cursor when reconnecting.
   A read returns available chunks in order. Each chunk is a byte sequence
   from stdout, stderr or the combined terminal stream. A provider must
   report a gap if it cannot resume. Keep terminal input and resize separate
   from observation. A controller must arbitrate input ownership.
5. Checkpoint edits from live processes as needed. At exit, including
   cancellation, publish remaining edits against the last acknowledged base.
   Final publication is idempotent. A transient failure retries publication.
   A PublicationConflict stops automatic progress and retains the dirty copy.
6. Detach the replica from that lease, then release the lease. Cleanup must
   tolerate lost acknowledgements. Keep final receipts and command output
   available for reconciliation after release. Never destroy a permanent
   Computer or interrupt another lease.

## What runs today

The [simulator](../../durable/compute/simulated.ts) uses a single synthetic file,
one writer at a time per Computer and explicit test controls for output,
edits and exit. A managed Computer disappears after its last release.
A permanent one remains. The simulator keeps requests and process state in
memory. The restart test restarts Pi while that provider remains alive.
It exercises neither machine restarts nor a real shell, provider or filesystem.

The opt-in [command bridge](../../durable/compute/commands.ts) supplies
start, reconcile and publish for the existing Pi shell tool. A service
must also resolve and describe the placement and authorize the bound target.
The bridge returns a preview of up to 32 KiB of output bytes. The
[Node test](../../durable/test/native.test.ts) selects this bridge explicitly.
The default local and Worker fixtures stay synthetic. The public client
operations and real provider adapters are separate phases.

Run from the repository root with the dependencies in durable installed.

```sh
npm run typecheck --prefix durable
npm test --prefix durable
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```
