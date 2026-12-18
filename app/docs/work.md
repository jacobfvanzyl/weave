# Inbox, notifications, search and navigation

Paths and commands use the app directory as their starting point.

Use `src/host/inbox.ts` and `src/session/inbox.ts` for the paired
Dispatcher's inbox. Recheck the exact item when opening an alert or a
`weave://inbox/<id>` link. Only mark it seen when its card is visible in
a focused window. Check the active pairing, Thread and pending decision
before answering. Keep decision expiry with the authority.

For WVE-282, Settings → Notifications changes shared per-category rules. Keep the
device opt-in separate. Use the Dispatcher's `alertAt` for Mac alerts. Fetch a private
review reason only in its dialog. Seeing a notice and dismissing it are separate actions.
Leave muted decisions visible in their threads. Ordinary completions stay quiet.

For WVE-280, a tap on an iOS push follows the same path. `Push.h` and `src-tauri/src/push.rs`
keep the last tap until the page is ready. `src/mac/push.ts` asks permission only on Enable,
and `src/host/push.ts` forwards registration changes over the pairing. Never persist a token
on the client. The approved development build uses `WeavePushEnvironment` of `sandbox`
in `Info.ios.plist` and a signed `aps-environment` of `development`. The build and install
scripts check both in the exported IPA. A distribution build would need `production` for both.
Keep the APNs signing key on the Dispatcher. With it configured and unlocked, leave
one request unseen through the grace period and tap the alert on a signed iPhone. Open a
second request on another device before 30 seconds and check the phone stays quiet.

Home, search and the next waiting request share `src/session/work-index.ts`. Index only the
current Dispatcher's own summaries and explicit local Project links. A result's actions belong
to that destination even when a different Block has the keyboard. `⌘K` opens the palette and
`⌘↩` opens actions. `⌘⇧U` visits a waiting request, `⌘⌥N` opens New worktree, `⌘F` finds
within a thread or terminal and `⌘⇧O` opens the thread outline. On a phone, Home is on the
bottom rail. The optional Mac menu bar item shows a count with no work titles. See
[the WVE-276 guide](specs/wve-276-daily-work.md) for the main workflows.

Open an external link through `src/app/external-links.ts` only on an explicit action.
`platform().openExternal` reaches the shell's `open_external` on every Apple device.
Keep link confirmations for agent content and keep full authorization URLs out of logs.
Do not rely on `window.open` in the shell. The iOS web view drops new-window requests.
