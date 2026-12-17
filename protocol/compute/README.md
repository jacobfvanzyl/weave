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

Every execution provider takes a [resolved Environment plan](environments.md)
alongside its matching placement (WVE-321). Personal defaults, a reusable
Environment and Project requirements produce one version before command
approval. Only the owner may grant trust to Project setup. Providers run
setup once, check installed tools before launch and keep the installation
outside the Working Tree. A plain ID and version cannot authorize setup.

The [simulator](../../durable/compute/simulated.ts) uses a single synthetic file,
one writer at a time per Computer and explicit test controls for output,
edits and exit. A managed Computer disappears after its last release.
A permanent one remains. The simulator keeps requests and process state in
memory. The restart test restarts Pi while that provider remains alive.
It exercises neither machine restarts nor a real shell, provider or filesystem.

The opt-in [command bridge](../../durable/compute/commands.ts) supplies
start, reconcile and publish for the existing Pi shell tool. Use
`shellService(provider, policy)` to bind a grant to the approved placement.
The bridge returns a preview of up to 32 KiB of output bytes. The
[Node tests](../../durable/test/native.test.ts) select this bridge explicitly.
The default local and Worker fixtures stay synthetic.

## Fly.io Sprites (WVE-319)

The [Node provider](../../durable/compute/sprites/index.ts) implements the
same contract. Give it one private SQLite database per logical managed Linux
Computer, a resolved plan and a trusted placement. Keep a single provider
owner for that database. Call `close()`
before closing SQLite or handing ownership to a replacement. The database
contains command text, provider identities and output. Keep it outside the
Working Tree and Pi journal. The API token stays in the transport.

Acquisition reserves a lease. Preparation creates or wakes the Sprite and
verifies ownership, private URL access and resource limits. CPU and memory
default to one CPU and 1024 MiB. Memory must be a whole number of GiB.
The provider requests a persistent 10 GB disk and 60-second auto-idle.
The caller supplies a runtime limit in milliseconds. At that deadline the
provider requests a kill and waits for exit evidence. These controls rely
on connectivity and do not guarantee a spending ceiling.

The provider owns the [exec socket](https://docs.fly.io/sprites/api/2026-12-01/websockets/open-an-exec-session).
Readers consume the first 64 KiB from SQLite and get a gap error if they
try to read beyond a truncated prefix. The reconnect offset counts all
output bytes. After interruption the provider can only
[reattach](https://docs.fly.io/sprites/api/2026-12-01/websockets/attach-to-an-exec-session)
by the recorded session ID. Missing dispatch proof, a lost session or a
known disconnect beyond 30 seconds leaves the outcome unknown. The writer
and its disk stay reserved for recovery. Confirmed exits and final
publication receipts remain readable after cleanup.

The [loopback fixture](../../durable/test/local-sprites.ts) supplies HTTP,
WebSocket and simulated revision acknowledgements. It never runs a shell.
The provider prepares its Environment through a separate exec socket and
assumes a replica at `/workspace`.
Machine-side capability checks, filesystem containment including symlinks,
and PandoFS synchronization still need a real attachment implementation.
No app, CLI or default Thread path selects the live endpoint.

Run from the repository root with the dependencies in durable installed.

```sh
npm run typecheck --prefix durable
npm test --prefix durable
WEAVE_TEST_DISPATCHER="$PWD/target/debug/weave" npm run test:worker --prefix durable
```

## Permanent Computers (WVE-320)

The [Node Host provider](../../durable/compute/host.ts) takes a trusted
connector argv, a resolved plan, a permanent placement, a private SQLite
database and a replica. Keep one provider owner per database. Give Pi
`shellService(provider, policy)`. A Mac and a Linux machine use the same private
[Host service](../../host/src/compute/mod.rs). This opt-in binary serves
one directory without enabling new methods on paired connections.

Build the two binaries together, then start the service on the Computer
under the account that should execute commands. Keep the state path short
for Unix sockets. Choose an empty private state directory outside the tree.

```sh
cargo build -p weave-host -p weave-holder
target/debug/weave-compute-host serve "$state" "$tree"
```

For local access use `[binary, "connect", state]`. For remote access use
a fixed command such as `["ssh", "-T", "homelab", "/opt/weave/weave-compute-host", "connect", "/run/user/1000/weave-test"]`
with paths appropriate to the machine. SSH runs its command through a
remote shell. Use administrator-supplied paths without shell metacharacters.
Never interpolate tool arguments or credentials into a connector. The
protocol sends commands and input through stdin. Each connection checks
the protocol version, OS, architecture and saved Host identity.

The service owns commands and background stdin. The adjacent `weave-holder`
owns each terminal and its screen. Readers can reconnect, replay separate
output streams from a cursor and request a terminal VT snapshot. The first
connection to write or resize holds input until disconnect. Each process
retains a 64 KiB output prefix and reports gaps beyond it. The private
state directory and provider database retain execution receipts after release.
Protect both like the tree itself.

A viewer or provider disconnect leaves the work running. After a service
crash, a saved exit can be recovered. Missing proof fences new writers
until manual reconciliation. Release leaves the service and tree intact.
A permanent shell runs with the account's filesystem permissions. Checking
the initial directory for traversal and symlinks does not sandbox shell
commands. Use trusted code only. Permanent Hosts reject CPU or memory caps.
For synthetic fixtures the caller can use the [PandoFS adapter](../../pandofs/README.md)
to reserve a writable checkout, checkpoint live commands and verify publication
before disposal (WVE-322). This requires a trusted supervisor on the Computer.
No installed service, CLI or app selects this path by default.

```sh
WEAVE_TEST_COMPUTE_HOST="$PWD/target/debug/weave-compute-host" node --test durable/test/host.test.ts
```

## Disposable Docker Computers (WVE-327)

The [Docker provider](../../durable/compute/docker/index.ts) takes the same
plan, placement, database and replica as a permanent Host. Select a managed
Linux Computer and pass a trusted Docker context and local image ID
(`sha256:…`). Only the Node provider needs Docker access. It uses
`docker exec -i` for the same private connector. The image must contain
the Host and holder for its architecture, Bash, coreutils and a writable workspace.
Use a compatible glibc base with no secrets or declared volumes.

Preparation creates one container per logical Computer. Defaults are one
CPU and 512 MiB. Set whole CPU and MiB limits on the Compute Profile.
Each container has a 256 PID limit, a non-root user, no added mounts,
no network and all capabilities dropped. The service and shell share a
Unix account inside the container. Trust the image and workload accordingly.
There is no wall-clock or storage quota. Commands use the tools installed
in the image. An approved [Git Grant](../../durable/connections/README.md#git-from-an-approved-shell)
can carry pack traffic over the private connector while container networking
stays off.

An unreconciled process or unpublished exit keeps its lease. The provider
checks a random ownership label, name, immutable container ID and image ID
before removal on final release. It keeps a deletion receipt across lost
replies. Closing the provider only disconnects. Revision checks still use
a synthetic replica, so keep this path limited to disposable fixtures.

Build with a context containing just the two Linux binaries and the
[Dockerfile](../../durable/compute/docker/Dockerfile). The optional
broken-image test needs a separate local image without the Host executable.
The fixture expects x86_64 by default. For an ARM64 image set
`WEAVE_TEST_DOCKER_ARCH=aarch64` and `DOCKER_DEFAULT_PLATFORM=linux/arm64`.

```sh
docker --context bazzite build --network none -t weave-compute:fixture "$context_dir"
WEAVE_TEST_DOCKER_CONTEXT=bazzite \
  WEAVE_TEST_DOCKER_IMAGE=$(docker --context bazzite image inspect weave-compute:fixture --format '{{.Id}}') \
  WEAVE_TEST_DOCKER_BROKEN_IMAGE=$(docker --context bazzite image inspect "$base" --format '{{.Id}}') \
  node --test durable/test/docker.test.ts
```
