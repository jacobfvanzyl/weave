# Rex Client Zero · WVE-383

A standalone Mac experiment. Weave draws Rex terminal Blocks in a Project sidebar and a Ghostty canvas. The official app can keep the same shells open. No Agent, Dispatcher, Host, pairing, or Project database is involved.

![Weave connected to the native t3-cloud Block after reconnecting](evidence/cloud.png)

## Run

From the repository root, with Node 24, the app dependencies, Playwright Chromium, the generated Ghostty web assets and a running local Rex server, run one of these commands.

```sh
node app/rex-zero/demo.ts                 # disposable local shell
node app/rex-zero/demo.ts --cloud         # also a remote tab via Rex host t3-cloud
node app/rex-zero/run.ts                  # browse existing Project Sessions
node app/rex-zero/run.ts 'Example'        # restrict the list to one Project
```

The demo prints the exact Session name and ID. Select that Session in Rex.app as well. **Closing the demo ends its disposable Session**, including both shells. Cleanup leaves a renamed Session or one with additional Blocks alone. Disconnect in the toolbar leaves the shells running. The normal launcher never creates or kills a Session.

For a fresh checkout, use `bun install --frozen-lockfile` under `app/` and `node node_modules/playwright-core/cli.js install chromium` there. The app lockfile currently hoists `ws` and its types via happy-dom. If `src/terminal/web/generated` is absent, follow the [app build instructions](../AGENTS.md) for `bun run ghostty:web`. The tested Mac had the matching generated assets already. No Tauri, Cargo or Xcode build is needed to launch it.

## Conventions

* Name an existing Session `Weave · Example`. An additional `Weave · Example / Build` appears under the same Project. The first matching Session in server order opens when you select the Project. This is a label convention, with no new persistent identity.
* Opening reads the Session's active window and focused shell, falling back to the first available shell. Select a different tab or Block in the sidebar. Other Block types are disabled. Selection is local. Refresh Projects to reread the directory, or reopen a Session to refresh its layout.
* Typing claims the selected Block's size. Viewing it leaves the owner alone. If another client owns a larger grid, Weave shrinks its font down to 6 px to fit. Extreme grids can still clip.
* Use the wheel or Find in terminal for scrollback. Disconnect and Reconnect open a fresh control connection and a fresh snapshot of the same Block. Let a command finish before switching or disconnecting. Input in flight at interruption is uncertain and is never replayed.

## Reproduce the checks

```sh
node app/node_modules/typescript/bin/tsc -p app/rex-zero
node --test app/rex-zero/check.ts
node app/rex-zero/demo.ts --check --cloud
```

The Node tests use synthetic bytes and labels. The last command creates a real disposable Session, drives Chromium keyboard events through the renderer, checks the exact string once via Ghostty search, reconnects, checks it again and removes the Session. Omit `--cloud` for local only. It does not control Rex.app.

For the two-client check, run the graphical demo with `--cloud`. For each tab, open it in both apps. Run `echo $$; stty size` in Weave, resize the window, then run it again. Enter `read -r -n 1 k; echo "key=[$k]"` in Weave and type x in Rex. Switch away and back in Rex, then type in Weave. Check the owner and size with `rex block call -b BLOCK size '{}'`. Print numbered lines with `for i in {1..1800}; do echo "row-$i."; done`. Scroll and search for `row-3.`. Run `n=1; echo $$; (sleep 3; echo offline-$$) &`, disconnect immediately, wait, reconnect and run `echo "$$/$n"`. The PID, variable and offline output should survive.

## Live results · 29 December 2026

The Mac ran Rex.app 1.0.2 and Rex server 1.1.0-preview.2 (API 64). The existing t3-cloud host ran 1.1.0-preview.3 (API 65). Both tabs belonged to one local Session. The remote tab was created with `rex window new --host t3-cloud`. The Mac server handled the native remote connection.

| Live check | [Mac](evidence/mac.png) | [t3-cloud](evidence/cloud.png) |
| --- | --- | --- |
| Shell before and after reconnect | Darwin arm64, PID 23017 | Linux x86_64, PID 557818 |
| Both clients connected to the Session, same Block visible | Yes | Yes |
| Weave keyboard, Rex.app x, then Weave again | x observed once | x observed once |
| PTY columns × rows from Weave, resize, Rex refocus, Weave input | 105 × 30 → 113 × 34 → 121 × 43 → 113 × 34 | 105 × 30 → 113 × 34 → 121 × 43 → 113 × 34 |
| Wheel and search through 1,800 lines, early line after reconnect | Passed | Passed |
| Exact input payload, counter after reconnect, output during disconnect | Once, 1, present | Once, 1, present |

Weave keyboard events were automated in Playwright against the live servers. The official client received its key via its `pane.send_key` action with the disposable tab selected. That action alone did not reclaim size. Switching away and back in Rex.app did. Server client lists, terminal size reports, shell output and Ghostty search provided cross-checks. The headed window was also exercised. No physical typing, network partition, server restart, mobile or sustained load test was performed. The stock app disconnected between runs and was reopened. The server and both shell PIDs survived.

## Transport and decision

[ADR 0053](../../docs/adr/0053-rex-and-portable-components.md) keeps transport separate from presentation. [run.ts](run.ts) builds the UI in memory, serves only those assets through Playwright interception and passes messages over its private pipe. The app opens no HTTP listener. [rex.ts](rex.ts) uses `rex whoami --autostart=false --json` for discovery, then connects directly over the Unix socket. It negotiates `rex.control.v1` at revision 64, uses `session.bootstrap`, `hosts.list` and `session.view`, and trades a `data.connect` ticket for a `rex.data.terminal.v1` WebSocket. Tickets stay in Node.

[stream.ts](stream.ts) uses the 64-bit WELCOME nonce to separate Rex APC messages from output, treating the bytes before the first matching APC as a Ghostty v1 snapshot. The [existing renderer](../src/terminal/web/view.ts) at Ghostty pin `108cacb17ed8990840cd14abfce43d8ed8503ca1` decoded both hosts. Subsequent VT bytes go directly into that replica. No capture polling. The wire references were [Herdrex termstream](https://pkg.go.dev/github.com/elonnzhang/herdrex/pkg/rex/termstream), [Herdrex client](https://pkg.go.dev/github.com/elonnzhang/herdrex/pkg/rex/client) and [rex-client](https://docs.rs/rex-client/latest/rex_client/). The installed server's `rex api describe` and live frames determined compatibility.

Concurrent terminal input RPCs initially scrambled remote commands. The adapter now serializes requests, batches pending keystrokes, checks acknowledged byte counts and separates writes at Enter. With a single combined write, even the Rex CLI could strand an immediate answer to Bash's `read`. The two-line check passed twice on both hosts after the fix. Acknowledgement means queued, with no proof of program consumption.

**Proceed with a bounded independent desktop client.** The renderer, simultaneous clients and native remote route work. Before daily use, move the pipe into a dedicated native shell, add revision and snapshot compatibility fixtures against every supported Rex release, reconcile layout events, and test backpressure and unexpected disconnects. The framing, first-APC boundary and binary codec are compatibility risks. This spike deliberately limits snapshots to 64 MiB, assumes UTF-8 input, ignores theme APCs and omits token resume, arbitrary Blocks, automatic reconnection and live sidebar updates.
