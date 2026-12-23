# WVE-378 · Mac and homelab, 23 December 2026

**Use Rex for the next interactive slice.** A real Codex Thread survived
loss of its views and transport. Keep authority, command receipts and
permissions in Weave. Losing the Agent itself still ends native continuity.

[Reproduce and tear down](README.md) with
`python3 -u -B prototypes/rex-agent/lab.py homelab`. The final run printed
`PASS`. These are live checks with disposable data and automated clients.
IDs and paths below are abbreviated. No T3 service, Dispatcher, new pairing
or central Thread database participated in the interactive path.

| Machine | Software and placement |
| --- | --- |
| Apple silicon MacBook Air | Rex 1.1.0-preview.2 API 64, Node 26.12.1, Codex 0.179.0. Rex host e2e557f2, Agent 61545495. Navigator and child here. |
| homelab, physical Linux x86_64 | Temporary Rex 1.1.0-preview.3 API 65, Node 24.24.0, Codex 0.179.0. Rex host cbb4b54c, Agent 1dce8f71. Parent here. Installed Rex API 10 left in place. |

SSH carried the Linux Rex socket. Rex owned the two private forwards in
a zero-window Session on Linux. The Mac dialed the Linux owner socket.
The reverse direction reached only the Mac grant socket. SSH also started
the isolated services, inspected a process and launched an independent
local Linux client. No Agent socket was forwarded directly by SSH.
The Linux archive matched the [preview manifest](https://blob.superlogical.com/api/releases/rex/preview)
at revision 1e625b63. The driver pins its URL and digest.

## Results

| # | Observed result |
| --- | --- |
| 1 | Both Rex IDs resolved through server.status and hosts.list. Each catalog offered read-only isolated Codex, approvals, streaming, interrupt and live follow-up. Only Linux offered delegation. Before Agent startup the reachable peer showed “Agent unavailable”. Route loss showed Rex unreachable. |
| 2 | A Rex terminal Block displayed both catalogs under Projects. The operator chose a checkout from Garden directly. |
| 3 | The shared origin grouped two Git roots. The two unrelated folders named garden remained separate. Owner/Thread 1dce8f71/d7d18309 survived replacement of the Session and tunnel. |
| 4 | The Mac Rex Block started Linux Codex gpt-6.1-sol. App Server returned the selected checkout. Linux ps and /proc/67238/cwd independently showed codex in that fixture. Provider Thread 01a2a1c3 differed from the Weave ID. |
| 5 | The first reply streamed seven draft updates and committed once at cursor 7. The activity showed read_marker and Linux-basil. A follow-up on the same provider session reached waiting and an explicit interrupt reached interrupted at cursor 13. |
| 6 | A real App Server item/tool/call requested the fixture read. Weave required approval for that operation. A detached Rex decision client answered 94e43eab once. The competing answer returned stale request. This tested a Weave-gated dynamic tool, outside Codex shell approvals. |
| 7 | The driver destroyed the last visible Session during the four-second read, verified running, and reopened the same Thread. One user input, one tool result and the same provider session remained. |
| 8 | A second Node navigator on physical homelab read the Linux owner socket independently. Its history and pending interrupt matched the Mac view, then both recovered the same committed messages. The iPad Air was locked and the second iPad timed out. No iPad, graphical Rex client or third-device acceptance is claimed. |
| 9 | Cutting SSH during an approved read broke the watch. The Mac view marked cached state unavailable and another Mac Codex turn completed offline from the peer. Restoring SSH recovered receipt 4025503d for request 7b2ad1b1 and cursor 21, without another submission. Restarting Linux Rex separately preserved history. Deleting the tunnel Session exited the forward with code 3 and removed its socket. Recreating it recovered the same history. |
| 10 | Linux Codex called commission_marker. After approval, Mac child 61545495/bddfa338 recorded the parent and completed with Mac-fern. The parent received the child reference. The operator checked completion at the child authority. One fixed turn, one read, 90 seconds, no descendants. |

A separate Linux **Agent restart** at cursor 33 retained the unanswered
request, receipt and messages. The original App Server process had ended.
The authority reported unknown, rejected a stale answer and exposed history
only. It never reconstructed the conversation by prompting a new process.

### Redacted Rex capture

```text
garden   git/example.invalid/weave/garden
  + 692f229e  Mac · Codex · …/garden
  + 75ae3f99  Linux · Codex · …/garden

Approval required · Linux / Codex
Read /tmp/…/garden/marker (up to 128 bytes) and return it to Codex
Request 94e43eab-…
/yes 94e43eab   or   /no 94e43eab
```

## What to retain

* Native session.new_block, session.describe_block, block.method and Rex
  events handled placement, method discovery, process inspection and
  Session events. A detached process query returned the login wrapper.
  Use actual Agent responses to establish readiness. Terminal captures
  supplied visual evidence only. A third-party graphical Block, mobile
  ergonomics and custom plugin subscriptions remain unverified.
* Use private forwards for typed operations and replaceable AG-UI snapshots.
  A RUN_FINISHED interrupt ends an observer run. An answer starts a new
  run on the original turn. Committed messages include tool calls and
  results. Draft text replaces state.weave.partial, even at the same cursor.
  Before wider adoption, supervise tunnel loss, test the native plugin
  contract, and measure large histories. This prototype rewrites a local
  JSON file and sends complete snapshots. It provides no bulk transport.
* Single-user experiment only. The local OS user and authenticated Rex
  peer with the owner forward are trusted as the person. Host IDs select
  routes. They convey no independent authorization. The reverse grant
  trusts the configured source service and cannot authenticate a malicious
  same-user process. Add revocable client identities and resource scopes
  before exposing this outside the private fixture. Keep provider-native
  resume, a crash-safe scalable store and out-of-session triggers separate
  from Rex layout restoration.

## Other verification

Eight focused Mac tests passed, including event validation with the pinned
AG-UI schema. The seven dependency-free tests passed on Linux. These use
a **simulated harness** for replay, lost acknowledgement, restart, invalid
targets, permission limits, symlink rejection, cancellation and same-cursor
draft replacement. The live network test dropped the link after acceptance.
It did not simulate a machine power failure.

Existing Durable regression suites passed with 197 Node tests and 14 Worker
tests, with 55 and one skipped respectively. The Worker run used a freshly
built current CLI in a temporary external target. The pre-existing debug
binary lacked the Thread command. No production install or migration.
