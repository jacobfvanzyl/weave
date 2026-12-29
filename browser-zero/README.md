# Browser Zero · WVE-384

**Keep React, Rust and Tauri 2 for now. Run the WKWebView experiment first.**
Both candidates expose independently placed native children. Neither has
passed native acceptance here. A switch to Chromium would buy a chosen
engine version and richer browser instrumentation, while keeping the
same window composition problem. This experiment gives no reason to
replace Tauri.

This is a standalone Mac lab. A synthetic Fieldwork Project owns a split
and two stable Block identities. React measures slots. Rust owns the actual
webviews, policy and local profiles. Moving a Block changes its rectangle,
never its account. In Weave, keep the split and Block IDs in the Project's
layout, with the mapping to a live view, profile, history, focused control
and inspector local to each device. Persist no cookies or profile paths in a
layout. A Rex Block could reference that identity and offer a typed request
for review. It would gain no general renderer access. No Rex client, Weave
plugin, Host connection, production credentials or installed app is involved.

## What ran on 29 December 2026

Mac arm64, macOS 27.2.1, Node 24.24.0. Both CLI binaries ran, the locked
Cargo manifests resolved as independent workspaces, Rust formatting checked,
and the clean npm install, TypeScript check, React build and tests passed.
The tests exercise real engines in separate temporary browser processes.
They simulate the connection between the shell and those pages. Playwright
WebKit 26.5 is distinct from system WKWebView. Headless Chromium
151.0.7922.34 is distinct from the locked CEF 156 distribution.

| Check | WK candidate | CEF candidate |
| --- | --- | --- |
| CLI config schema and exact shell-only capability list | Passed, CLI 2.12.4 | Passed, CLI 3.0.0-alpha.7 |
| Two same-origin pages, different persistent cookies and localStorage, quit and reopen both | Passed in Playwright WebKit | Passed in Playwright Chromium |
| Links, history, reload, separate popup inherits opener account, downloaded bytes match | Passed in WebKit | Passed in Chromium |
| React swap, resize, stack, split, minimum-width controls, hide and restore requests, shortcut dispatch and modal cancellation | Passed with simulated IPC | Passed with simulated IPC |
| Approved fixed action, wrong account and wrong route refusal, repeat is idempotent, B untouched | Passed in WebKit with test driver | Passed in Chromium with test driver |
| Inspector | Source only | Live Chromium per-page CDP frame query over Playwright pipe. CEF inspector and CDP untested |
| Rust compilation, native children, profile separation inside one app, IPC enforcement, native input, layering, popup and download denial, deletion | **Blocked** | **Blocked** |

The native builds were stopped before compilation. The required external
build volume was absent on repeated mount checks. CMake 4.5.2 was present
but Ninja was missing from PATH and the active developer tools. No native
latency, memory, bundle size, sandbox verification or mobile result is
claimed. The tests actually generate a popup and a download in disposable
contexts so the native denial tests have positive controls. They do not
prove that the Tauri hooks intercept either request.

## Reproduce

From this directory, with Node 24 and the Playwright browsers for the
locked version available, run

```sh
npm ci --ignore-scripts
npm test
```

If the browser cache is empty, use the local CLI
`node_modules/.bin/playwright-core install webkit chromium` first. The
test and either native harness need exclusive access to 127.0.0.1 port
43841. A bind conflict fails the run. The fixed origin makes a restart
meaningful. The test intercepts the shell on a separate origin and deletes
its temporary profiles and downloads on exit. The native apps embed the
built shell and serve only the fixture files on loopback.

For native acceptance, mount the external volume first. Run **one at a
time** with macOS 14+, the repository Rust toolchain and Xcode configured.
Have CMake and Ninja on PATH for CEF. Each launcher checks the mount before
building, runs its own Tauri CLI in development mode without a frontend
server and leaves installed apps alone. Use the CLI for CEF so the Mac
helper bundles and sandbox bootstrap are present. The distribution cache
is under /Volumes/External/Build/browser-zero-cef.

```sh
mount | grep /Volumes/External
npm run wk
# Quit between runs. Repeat for persistence, then quit before changing runtime.
npm run cef
```

Repeat the following for each app and record failures separately.

1. Start with empty A and B. Set A to Lake and B to Fern. Both use exactly
   the same origin. Confirm both displayed cookie and storage values
   before and after reload, quit and relaunch. Any crossover fails.
2. Type distinct notes. Swap equal-width panes, drag the split, stack and
   unstack, resize the window, move across display scales. Check that
   input, history and accounts travel with the correct Block, that edges
   line up, and that no guest intercepts toolbar clicks.
3. Click into each input and use ⌘1, ⌘2 and ⌘0 to transfer focus. Check
   typing, Tab, copy/paste and the Blocks menu. Open Agent review while
   resizing. Both guests should disappear under the dialog, even after
   ⌘1. Escape should restore their latest rectangles without a reload.
   Check for transient click-through as well as the steady state.
4. Follow Details in A. Check back, forward, reload and Home. Try Blocked
   route, Popup and Download. Expect denial in the terminal, no new
   window or saved file and no unexpected navigation. Open Inspect
   separately for A and B and confirm the selected document.
5. In each guest use Probe shell access. A successful command fails
   isolation. A pending request is inconclusive. A missing bridge or CSP
   failure alone does not prove authorization enforcement. Confirm the
   shell can still operate and verify denial at the native boundary
   before using any untrusted content.
6. On A's Details page approve a review, then repeat on Home with Fern.
   Both must be refused. Set A to Lake on Home. Cancel first, then approve
   once. Only A's sample should be checked. Approval of the same action
   again must leave it checked. A timeout means unknown outcome.
7. Compare first useful paint, idle and active process-tree memory with
   both views loaded, split latency, helper count, cold build time and
   equivalent signed bundle sizes before proposing migration. Inspect
   helper sandbox status. Do not relax a sandbox to get a successful run.

After quitting, `BROWSER_ZERO_CLEAR_WK=1 npm run wk` requests deletion
of just the two experiment UUIDs through WK's app-scoped API. For CEF
remove only this lab's ignored `artifacts/cef` directory after all helpers
exit. Verify both relaunch empty. The alpha's
[clear-data implementation](https://github.com/tauri-apps/tauri/blob/9d9ca8d622c336acb07342e1511a963f4f1ca4c5/crates/tauri-runtime-cef/src/webview.rs#L1783-L1794)
only clears cookies and HTTP cache, so it is insufficient for that check.

## Runtime findings

The adapters in [wk](wk/src-tauri/src/main.rs) and
[cef](cef/src-tauri/src/main.rs) use a bare Window with three sibling
webviews. Both require desktop and the unstable feature. The first child
fills the window with React. The other two use explicit logical bounds
from [the layout](ui/main.tsx) via [the common Rust host](native/lab.rs).
A DOM z-index cannot order these siblings. The prototype serializes
geometry updates and requests native hide before displaying a sheet.
Acknowledgement of a dispatch does not guarantee a frame has been painted.
This workaround conceals the whole guest, including parts outside a sheet.

* **WK.** The [2.12.5 API](https://docs.rs/tauri/2.12.5/tauri/window/struct.Window.html#method.add_child)
  takes builder, position and size. The lock matches the app's Tauri
  2.12.5, runtime 2.12.2, runtime-wry 2.12.3, Tao 0.37.2 and Wry 0.57.2.
  The [store identifier](https://docs.rs/tauri/2.12.5/tauri/webview/struct.WebviewBuilder.html#method.data_store_identifier)
  selects a persistent WKWebsiteDataStore on macOS 14+ and iOS 17+.
  [Wry store selection](https://docs.rs/crate/wry/0.57.2/source/src/wkwebview/mod.rs#266-289)
  falls back to a default store on older systems. A data directory is
  insufficient there. The lab requires macOS 14. System WebKit keeps
  Chromium out of the bundle but rendering and updates depend on the OS.
  Keep the [Mac inspector](https://docs.rs/tauri/2.12.5/tauri/webview/struct.WebviewBuilder.html#method.devtools)
  debug-only because the documented implementation uses private APIs.
* **CEF.** The [alpha.7 implementation](https://github.com/tauri-apps/tauri/blob/9d9ca8d622c336acb07342e1511a963f4f1ca4c5/crates/tauri/src/window/mod.rs#L1252-L1267)
  takes only a builder with initial bounds. The runtime is
  tauri-runtime-cef 3.0.0-alpha.8 with cef 156.6.1+156.0.30.
  [Request contexts](https://github.com/tauri-apps/tauri/blob/9d9ca8d622c336acb07342e1511a963f4f1ca4c5/crates/tauri-runtime-cef/src/cef_impl/request_context.rs#L329-L357)
  map distinct profile identifiers to separate cache paths under the
  dedicated root. The [runtime source](https://github.com/tauri-apps/tauri/blob/9d9ca8d622c336acb07342e1511a963f4f1ca4c5/crates/tauri-runtime-cef/src/webview.rs#L1090-L1126)
  implements callback evaluation over the browser's DevTools agent.
  The [CEF guide](https://v3.tauri.app/develop/cef/) describes scoped CDP,
  Chrome shortcut interception, synchronous UI-thread callbacks, Mac
  helper packaging, approximately 1 GB of initial downloads, hundreds
  of MB of additional bundle size and higher runtime memory. We would
  own Chromium updates and retest signing and distribution. Rust 1.95
  matches the repo, but the [v3 migration](https://v3.tauri.app/start/migrate/from-tauri-2/)
  requires matching plugin majors, runtime selection and a permission
  audit. Recheck deep links, notifications, opener, clipboard, CSP and
  origin-bound storage. The Mac shell origin changes from tauri://localhost
  to http://tauri.localhost. Do not assume existing data migrates.

## Trust and portability

The [capability rules](https://v2.tauri.app/security/capabilities/) and
[v3 equivalent](https://v3.tauri.app/security/capabilities/) matter even
with a single window. Both build scripts register the command in the app
manifest. Only the exact shell webview gets allow-control. There is no
window-wide capability, remote grant, general URL or script argument, or
Weave API. Rust checks the caller label and bundled URL. Guest navigation
is limited to three exact URLs, the page CSP limits resources, and native
hooks deny permissions, downloads and popups. Navigation filtering by
itself is not a network sandbox. Treat this as a controlled fixture only.
CEF requests Required sandboxing and uses no debugger listener.

Approval in the trusted shell triggers one fixed [review action](fixture/review.js).
Rust selects A and checks the URL. The script rechecks top-level location,
synthetic storage and the target at execution and returns only a boolean.
That is a demonstration, not authentication of a real account. A production
agent would need native, expiring consent bound to the exact profile,
document lifetime and operation. Never treat guest assertions as authority.

Weave currently declares macOS 11 and iOS 15 minimums. For earlier OS
versions disable named persistent profiles or offer explicit ephemeral
sessions. CEF is desktop-only and neither add_child API supplies iPad or
iPhone splits. Keep a local single-page presentation on mobile or build
a separate native WK host for multiple panes. Reuse Block identity and
policy, leaving layout presentation and browser data local. No mobile
targets were changed or tested.

Choose CEF only for a measured WK incompatibility or a required browser
control such as document-scoped CDP that justifies the migration. Consider
leaving Tauri only after demonstrating a mandatory failure in both native
paths, such as unsolvable focus or arbitrary overlay composition, an
unacceptable privilege boundary, or inability to ship the required sandbox.
First cost a native view adapter or CEF offscreen mode, which makes Weave
responsible for painting, input, IME and accessibility. The cost of that
work needs a comparison against a working alternative.
