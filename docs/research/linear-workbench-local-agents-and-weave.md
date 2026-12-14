# Linear Workbench, local coding agents and weave

Research snapshot, 2026-12-14. Sources include Linear’s public documentation and GraphQL schema, weave at `32fb0773`, the installed CLI’s help and the Personal workspace’s webhook issues. No Workbench device was paired and no integration was run.

**Linear can start and follow local Codex and Claude Code sessions.** I found no published way to register weave in the Local picker, supply an arbitrary ACP command or attach Workbench to an agent that weave already started. For monitoring, the closest supported route is a Linear agent called **@Weave** that reports selected work from a weave Host into a Linear issue. [Merlin](https://linear.app/integrations/merlin) already demonstrates this model with local agents, progress, follow-ups and Stop.

## What the update added

[June’s coding sessions](https://linear.app/changelog/2026-06-11-coding-sessions) ran in the cloud. The [Orbit 2026 release](https://linear.app/releases/2026) introduced Workbench as an opt-in beta covering cloud and local work.

1. Enable Workbench in Preferences if available. On the computer that will run the agent, open Linear desktop → Workbench → … → Local agent settings. Connect the workspace, sign in to Codex or Claude Code and select code folders if prompted.
2. In Workbench → New chat → Code → Local, choose the device, repository and agent. Attach an issue or project for context. Local usage counts against the provider subscription and its limits, with no Linear AI credits consumed.
3. The phone can start or resume a chat. The connected computer does the work, pauses during sleep and reconnects on wake. See the [setup guide and FAQ](https://linear.app/docs/workbench).

## What Linear monitors

**In Workbench**, the unit you follow is a conversation. Group chats by project, collapse running work, expand the agent’s steps or snooze a chat until it needs attention. Open *Needs input* to answer a question or review an approval. When there is a linked pull request, review the diff alongside the summary and test results. New chats are private by default, even when started with Build on a shared issue. The issue can still expose linked PR metadata. [Workbench guide](https://linear.app/docs/workbench)

**Local execution still involves the cloud.** Linear [says sessions live in the cloud](https://linear.app/workbench) and lists custom agents under cloud agents. Its public materials describe the device setup and visible results. They do not identify the transport between desktop and provider, enumerate all data uploaded from a local run, or document passive monitoring of unrelated terminal sessions. The public [agent API](https://linear.app/developers/agent-interaction) and [SDK schema](https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql) describe a separate integration contract. They do not establish how Linear’s built-in agents communicate internally.

**For an integrated agent**, Linear derives status from the activities the app sends. An app can publish only to its own sessions. A progress summary (`thought`) or tool milestone (`action`) shows work, an `elicitation` asks for input, and a `response` or `error` reports the outcome. The schema also includes `stopping` alongside the six states in the guide. After 30 minutes of silence a session can go stale and a new activity can revive it. Session completion is distinct from closing an issue. Some activities also create comments, so the audience can differ from a private Workbench chat. [Session lifecycle](https://linear.app/developers/agent-interaction) · [Activity visibility and timing](https://linear.app/developers/agent-best-practices) · [Schema](https://github.com/linear/linear/blob/master/packages/sdk/src/schema.graphql)

## Two ways to use weave

### Launch from an issue

Linear’s [custom script](https://linear.app/docs/open-issues-with-custom-scripts) runs an executable configured in `~/.linear/coding-tools.json` under *Work on issue*. A wrapper could validate the selected directory against a known Project, pass `LINEAR_PROMPT` on stdin, and use `LINEAR_ISSUE_IDENTIFIER` as a label. The script interface describes a handoff only. Monitoring stays in weave.

A possible wrapper would use these existing commands. The first returns the thread and turn IDs. The second uses those IDs to follow that exact turn, including events it missed at startup.

```sh
printf '%s' "$LINEAR_PROMPT" | weave run --cwd "$approved_directory" \
  --label "$LINEAR_ISSUE_IDENTIFIER" --key "$launch_id" --detach --json
weave threads follow "$thread_id" --turn "$turn_id" --json
```

Use a unique key per intentional launch and reuse it only for retries. A headless run normally rejects unapproved requests when nobody is attached. Check the agent’s mode too, because it can authorize actions before weave is asked. The example omits policy selection, input validation and ID extraction. [Run command](../../cli/src/commands/run.rs#L53-L117) · [Following a turn](../specs/wve-85-host-protocol.md#L2833-L2853) · [Permission policy](../adr/0026-headless-threads-start-in-the-agents-configured-mode-and-say-what-their-policy-rejected.md)

### Follow and steer work in Linear

The following is a proposal. Install a [workspace OAuth app](https://linear.app/developers/agents) with `actor=app`. Enable Agent Session events for the session UI. Add `app:mentionable` and `app:assignable` for mentions and delegation as needed. The person remains the assignee. Keep the app credentials in the Dispatcher and limit starts and follow-ups to the configured workspace, team, person and Project. Treat issue text as untrusted input.

| Linear interaction | Proposed weave behaviour |
| --- | --- |
| Share work already running | Call `agentSessionCreateOnIssue` and bind the returned session to the Host and thread. Store turn IDs per request. Several sessions may concern one issue. |
| Mention or delegate to @Weave | On `created`, record the session once and make a [keyed Dispatcher delivery](../specs/wve-175-dispatcher.md#deliveries) for `thread/run`. The Host runs the agent. |
| Show progress | Observe only the linked thread. Save the [journal ID and sequence](../specs/wve-85-host-protocol.md#journal-and-events) for catch-up. Publish sanitized milestones, results and PR links. Keep raw tool output, secrets and private reasoning out of Linear. |
| Receive a follow-up | Deduplicate `prompted` by activity ID. Use [steering](../specs/wve-85-host-protocol.md#L768-L798) if supported or hold the prompt for the next turn. |
| Wait for permission | Use the Host’s [Ask policy](../../protocol/src/policy.rs#L33-L60) if the run should wait unattended. Point the person to the [weave inbox](../specs/wve-175-dispatcher.md#L1228-L1263). The [Dispatcher as a service](../../host/src/client.rs#L930-L978) can observe requests but cannot answer them. A Linear reply must never approve a tool. |
| Receive [Stop](https://linear.app/developers/agent-signals) | Suppress pending follow-ups and cancel the active turn. Confirm only after it has stopped. [Cancellation targets a thread](../specs/wve-85-host-protocol.md#L794-L798), so isolate delegated work and guard against a delayed stop hitting a later turn. A disconnected Host cannot guarantee immediate cancellation. |

## What to prove first

**Start with one explicitly shared, planning-only turn.** Check where its [session and activities](https://linear.app/developers/agent-interaction) appear on desktop and mobile, who can read them and whether they enter Workbench. Test follow-up, Stop and duplicate delivery on an isolated thread before enabling remote coding. Workbench’s Local picker, live terminal and live preview are outside the documented third-party contract.

For incoming work, [WVE-146](https://linear.app/jacobfvanzyl/issue/WVE-146) covers admission, [WVE-117](https://linear.app/jacobfvanzyl/issue/WVE-117) the public Edge and [WVE-283](https://linear.app/jacobfvanzyl/issue/WVE-283) scoped external actions. All three were in Backlog on 2026-12-14. [ADR 0043](../adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md#ingress) describes the intended flow. Two details matter for Linear.

- [Linear webhooks](https://linear.app/developers/webhooks) require public HTTPS and document retries for any non-200 response or a delay over five seconds. WVE-117 proposes HTTP 202. A Linear route should return **200 after durable receipt**, preserve the raw bytes for HMAC verification and account for queue delay when checking the signed timestamp against the trusted receipt time.
- A separate [ten-second deadline](https://linear.app/developers/agent-interaction) applies to the first activity or external URL on creation. An online Dispatcher can report that a Host is offline. If the Dispatcher itself is offline, the Edge has no app credentials and cannot acknowledge the session in time. A queued webhook can therefore look unresponsive in Linear. Test recovery and reconcile stop requests before starting delayed work.
