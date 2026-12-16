# Running Weave shell commands on a Fly.io Sprite

WVE-319, 2026-12-16. The [Node provider](../../durable/compute/sprites/index.ts)
at `c5f69585` ran four shell commands on one disposable Linux x86-64 Sprite.
All four exited with code zero. The last command survived a provider restart,
and its on-disk counter recorded a single launch.

## What ran

A temporary harness on the Mac used Node 26.12.1, flyctl 0.5.30 and the
[command bridge](../../durable/compute/commands.ts). No model call or cloud
Thread was involved. A separate lease kept the Computer available between
commands. Without that lease the provider deletes the Sprite on final release.

The personal organization issued a [child token](https://docs.fly.io/sprites/api/2026-12-01/tokens/mint-a-token)
with a three-minute lifetime and one allowed creation. Adding a name prefix
had prevented setting ownership labels. A trial with an external group ID
also failed authorization. Those rejected requests created nothing. Keeping
the creation limit and dropping the prefix let the original provider verify
the name, ID, organization and random owner label. The token stayed with
the local provider. All temporary tokens were revoked.

The Sprite used one vCPU, 1 GiB RAM, a persistent 10 GiB disk, private URL
access and a 60-second idle timeout. The provider deadline was 60 seconds.
A separate `fly sprites exec` call created a writable `/workspace/wve319`
directory on the empty machine. The only files were synthetic fixtures.
Attachment and publication acknowledged revision 1 locally. This leaves
Environment installation, symlink containment and PandoFS replication untested.

## Timings

Mac wall time includes the network. A warm sample starts before lease
acquisition and ends after exit, simulated publication and lease release.

| Step | Elapsed |
| --- | ---: |
| Create, inspect, start and verify ready | 3.484 s |
| Prepare the test directory via flyctl | 1.704 s |
| Three warm calls in order | 1.129 s, 1.122 s, 1.638 s |
| First output of the restart probe | 1.122 s |
| Whole restart probe including a seven-second sleep | 8.127 s |
| Verify ownership and delete after the final release | 0.987 s |

Each warm call checked its working directory, wrote and checked a file,
then emitted `ok` on stdout and `!` on stderr. Every call made two sequential
Sprite lookups before opening its exec socket, one during preparation and
one at dispatch. Together these took 439–441 ms. That accounts for about
39% of the 1.129 s median. The three samples measure this route and workload
only. To reduce latency, first investigate sharing a readiness check while
retaining the grant, ownership and revision checks at dispatch.

## Recovery and cleanup

The last command appended one line to a fresh file, printed `started`,
slept for seven seconds, printed `completed` and counted the lines. After
the first seven bytes arrived, the harness closed the provider and SQLite,
waited 1.8 seconds, and reopened both with the same database. Reconciliation
returned exactly `startedcompleted1\n`. This exercised a new provider instance
within [Fly's reattachment window](https://docs.fly.io/sprites/api/2026-12-01/websockets/attach-to-an-exec-session).
The [local tests](../../durable/test/sprites.test.ts) cover missing proof
and expiry beyond the window.

The final delete returned HTTP 204. A separate organization lookup verified
the Sprite was absent. SQLite showed five released leases, no active lease
and no remaining machine binding.

## Cost

The [per-Sprite usage report](https://docs.fly.io/sprites/api/2026-12-01/usage/read-sprite-usage)
for 08:19–08:20 UTC first returned zeroes with `partial: true`. At 08:25 UTC
it returned `partial: false` for the deleted Sprite. Query the full UTC
minute by name with `fly sprites usage` and wait for settlement.

| Meter | Measured | [List rate](https://fly.io/pricing/) |
| --- | ---: | ---: |
| CPU | 0.626822 CPU-seconds | $0.0385 per CPU-hour |
| Reserved memory | 2,454,011,904 byte-seconds | $0.021875 per GB-hour |
| Hot disk | 796,395 byte-seconds | $0.000683 per GB-hour |
| Cold disk | 0 byte-seconds | $0.000027 per GB-hour |

The estimated resource cost for the whole run was about **$0.000021**.
Divide seconds by 3,600 and byte-seconds by 3,600 times the bytes per GB
before applying each rate. Using binary units gives $0.00002059 and decimal
units gives $0.00002162. The memory estimate uses the API's reserved-memory
counter as a proxy for the pricing page's memory usage. The estimate excludes
credits, plan fees, rounding and traffic (130 bytes of network egress).
It covers bootstrap, four small commands and cleanup. It does not predict
the cost of a build, an idle retained machine or a model turn.
