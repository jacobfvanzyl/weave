# Optional integrations

The experiment in [WVE-285](https://linear.app/jacobfvanzyl/issue/WVE-285) runs as a separate process.
The Host, Dispatcher, agents, CLI and apps build and run without this directory.
No integration starts with Weave. Bun is needed only to run this experiment.

## Observing a turn

[turn.ts](turn.ts) calls `weave threads follow THREAD --turn TURN --json` on the local Host.
It observes one turn, checks the thread and turn IDs, and reduces the journal to a small set
of progress signals. A consumer receives only those signals. The observer process sees the
journal in memory, so run it only on a trusted machine. The interface limits data passed to
the consumer. It does not sandbox third-party code.

[The Linear adapter](linear/agent.ts) owns the issue binding, OAuth identity check, GraphQL,
fixed activity text and delivery receipts. [The command](linear/monitor.ts) connects the
observer to either a local preview or the publisher. Removing `integrations/linear` leaves
the observer and its tests usable. An interrupted publisher can stop the observer only.
The Host continues to own the agent, journal, approvals and cancellation.

## Preview on the local Host

Use the two IDs returned by `weave run --detach --json` for a planning turn you have chosen.
Run this while its thread is open. The default prints the proposed activity content locally.
It sends nothing and opens no receipt database.

```sh
bun integrations/linear/monitor.ts --issue WVE-285 --thread "$thread_id" --turn "$turn_id"
bun test integrations
```

A tool milestone appears once regardless of how many tools the agent uses. A waiting turn
reports that input is needed in Weave and exits 7. Run the same command again after answering
in Weave. This reports waiting as informational progress. There is no inbound reply handler.
Cancellation exits 5, failure 4 and early stop 6. A lost observer cannot certify that work ended.
The experiment stops on a switch to a different turn, including a Host continuation.

## Explicit live trial

Use a private [Linear app](https://linear.app/developers/agents) and a separate app access token.
The app needs access to read the intended issue and write its session and activities. Use the
app user's verified viewer ID for this installation. A client ID, client secret or personal
tracker key cannot substitute for the app token. Keep the token out of shell history, argv,
the repository and the agent environment. The publisher reads it once from standard input.

```sh
bun integrations/linear/monitor.ts --issue WVE-285 --thread "$thread_id" --turn "$turn_id" \
  --publish --workspace "$workspace_slug" --app "$app_user_id" < "$protected_token_file"
```

This writes to the issue and may create comments visible to other readers. The app must be
active, the app user and workspace must match, and the issue must be current and belong to
the named team. The first matching turn start creates a session. Check its visibility in the
issue, Workbench and mobile separately. Linear documents [session event subscription](https://linear.app/developers/agent-interaction)
as enabling the agent UI. This experiment registers no webhook and accepts no external commands.

The adapter stores IDs and delivery steps in `$XDG_STATE_HOME/weave/linear-monitor/receipts.db`
(default state root `~/.local/state`). Keep the same local Host directory and state root on
replay. Each step is published at most once per installation, issue, local Host directory,
thread and turn. An unconfirmed write leaves a pending receipt and blocks a blind retry of that
step. Compare it against Linear before recovery. Automatic reconciliation is outside this trial.
Stop the monitor to stop publishing. Revoke the app separately to withdraw its access.
Neither action removes existing issue history.

## Later stages

- [WVE-286](https://linear.app/jacobfvanzyl/issue/WVE-286) should use the ingress design in
  [ADR 0043](../docs/adr/0043-the-dispatcher-keeps-the-inbox-and-sends-pushes-directly.md#ingress).
  Keep public receipt and queueing at the Edge. A provider adapter at the Dispatcher should
  hold secrets, validate signed events and translate them into scoped operations under saved
  rules. Use ordinary Host deliveries, steering and cancellation. No provider-specific ACP
  methods, Host events or agent prompts are required.
- [WVE-287](https://linear.app/jacobfvanzyl/issue/WVE-287) should keep links, plan translation
  and publishing choices in the adapter. Clients should use existing pairing and navigation,
  expose actions only when configured and resolve approvals against live Host requests.
  Disabling an integration must preserve ordinary Sessions and pending work.
