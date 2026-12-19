# Isolated integration tests and visual checks

Paths and commands use the app directory as their starting point.

The `*.host.test.ts` files run the client against a dev Dispatcher and dev Hosts that joined it
(`src/host/testing/dev-dispatcher.ts`, `dev-host.ts`) in isolated directories,
never the installed Host or the person's Dispatcher. The store pairs with the
dev Dispatcher and reaches the Hosts through it, as the app does. The dev
Dispatcher runs `weave dispatcher run --listen 127.0.0.1:<free port> --url ws://…`, so turning its
WebSocket on makes no Tailscale Serve entry: keep it that way, and check `tailscale serve status`
is unchanged after a run. They skip unless the binaries are built: `(cd .. && cargo build -p
weave-cli -p weave-holder -p weave-fake-screen)`. The holder gives the dev Host terminals. They run
in Vitest's `node` environment, since happy-dom's WebSocket fails the upgrade.

Transcript rendering tests use static journals in `src/chat/fixtures/journals/`.
Review changes to these fixtures with the snapshot diffs.

Use `?mock=home` to exercise the paired directory, an approval, a question,
a named Thread, command history and a synthetic local note library with no network.
Run `bun run ui:check --flow findWork --browser webkit` after building.
The work index joins local titles with owner summaries in memory. Keep
queries local and never open a Thread or fetch a command log to build it.

Use `?mock=native` to exercise an approval during a home move. After building,
run `bun run ui:check --flow native` and repeat with `--browser webkit`.
With the workspace debug binaries built, Node available and dependencies
installed in `durable/`, `bun run test src/host/native.host.test.ts` pairs an
isolated device and Dispatcher with local workerd. It tests two viewing
Sessions and sends the synthetic home's end separately to the owner. It
uses a deterministic model and makes no cloud requests.

`?mock=` picks a fixture scenario (`list`, `thread`, `running`, `unreachable`, a Host the
Dispatcher can't reach, `offline`, the Dispatcher itself out of reach, `banner`, `empty`, a
Dispatcher no Host has joined, `unpaired`, the pairing screen, `markdown`, the fake agent's rich
Markdown reply, `terminals`, a thread with its worktree's terminals to place, and `session`, a
Session someone arranged: two tabs, Blocks docked side by side and one above another, a floating
terminal, a minimized thread and a Block of a type the app doesn't have), `desk` (two threads side
by side), `inbox` (two permissions in one thread and a question outside a Session), `review` (transcript and changes), `screens` (window failure states), `apps` (App Blocks) and `desktop`
(a dedicated display simulated with generated frames). `?idiom=phone` or `?idiom=pad`
stands in for the device in a browser, since the layout follows the device, not the window's width.
The Mac and iOS debug builds also accept a launch argument, e.g. `--mock=desk` or
`--mock=desktop`. With `--mock` alone the app shows Home. These runs use the actual WebKit
shell with fixture data and no Host connection. Use a test bundle or simulator for UI checks
that change device preferences. A release build ignores these launch arguments.

Use `bun run build` followed by `bun run ui:check` or `bun run ui:check --browser webkit`
to replay Home, worktree creation, search actions and aliases, focus and shared controls across
Blocks, chat, Bot schedules, App Block ownership, app selection and desktop controls against
built fixtures. The running Thread check covers both motion preferences. The desktop check
also tracks the same canvas through zoom, float and dock on Mac. The harness serves
only the selected fixture and its bundled assets in a new browser context. It starts no
server and never pairs a Host.
Pass `--device phone`, `--device tablet` or `--device mac` to narrow the run, `--out <dir>`
to save screenshots and `--dist <dir>` for a separate build. The optional checks use
`playwright-core`. If matching browsers are missing, install the ones you need with
`bun run playwright-core install chromium webkit`. These checks cover web layout and
interaction. Pass `--video-dir <dir>` for an additional WebCodecs check with the Mac
encoder's synthetic frames. See [the helper guide](../../screen/AGENTS.md) for the command
to generate those files. Test the native shell, helper and permissions separately.

For Thread rendering, see the [T3 Code parity map](../../docs/research/2026-12-14-t3-thread-parity.md)
and [comparison harness](../scripts/thread-parity/README.md). Run its Weave examples in either
browser without a Host. A separate pinned T3 checkout adds paired captures, test evidence
and an offline review. Keep generated captures and review notes outside the repository.
For file, media, Find and Changes interactions, add the harness's
[`--destinations` runs](../scripts/thread-parity/README.md#check-files-media-and-change-review).
The controller in those runs is synthetic. Use `src/host/local.host.test.ts` with
matching debug binaries to check identical paths on two real test Hosts.

The Bun patch for `@base-ui/react` names WebKit's focus guards for VoiceOver. Their button
role lets swiping reach the popup (see [Base UI #5237](https://github.com/mui/base-ui/issues/5237)).
Keep their focus handlers and the hidden state on other engines. On a Base UI upgrade,
check the Commands dialog in WebKit for unnamed buttons and backward and forward Tab
navigation. Retire the patch when the library supplies a name.
