# Thread parity lab

The [casebook](../../../docs/research/2026-12-14-t3-thread-parity.md) is the source for the review. This directory is optional developer tooling. It runs from `app/`. It does not add a route, runtime dependency or a test-only mode to the installed app.

For the first two phases, see [the reading and reply checks](../../../docs/research/2026-12-15-thread-reading-actions.md) for the measured builds, observations and remaining manual checks.

## Start in Weave

Use the Bun version in [package.json](../../package.json). Keep generated files outside either checkout. The examples use one fresh directory per run.

```sh
cd app
bun install --frozen-lockfile
OUT="$(mktemp -d)"
bun --no-install scripts/thread-parity/report.ts
bun --bun run tsc -p scripts/thread-parity/tsconfig.json
bun run playwright-core install chromium webkit
bun --no-install scripts/thread-parity/weave.ts --out "$OUT" --browser chromium
bun --no-install scripts/thread-parity/weave.ts --out "$OUT" --browser webkit
```

The first command after `OUT` validates the ledger, reference structure, case numbering, example-to-case mapping and model probes. Typechecking covers the Weave fixtures, collectors and report generator. T3 compiles the two `t3-*.tsx` files against its own source during its browser tests. Use `--sample notes` on the Weave collector to run only one input in its own subdirectory. A partial run cannot replace a complete set.

Each engine builds with the project's Vite config, production content policy, styles and a disposable entry point. Playwright intercepts requests for the fixture and its built assets, fails on other network requests and blocks sockets. There is no pairing, account, clipboard or Host connection. The type and browser checks use the same [Ghostty and browser prerequisites](../../AGENTS.md) as the app where applicable.

### Check reading and reply actions

The normal run also checks heading spacing, lists, quote treatment, table edges,
prompt whitespace and the work disclosure. To exercise controls, run

```sh
for engine in chromium webkit; do
  bun --no-install scripts/thread-parity/weave.ts --browser "$engine" --out "$OUT" --actions
done
```

The [actions](actions.ts) use keyboard activation in a wide dark Block and taps
in a narrow light Block. They check copied content and denied writes with a private
clipboard, code contrast and wrapping, Markdown preview, an inert diagram and its
fallback, file destinations, selections and jumps in the folded and replayed
timeline. Keep each `*-actions` directory with its `results.json`. The checks use
browser ranges for text selection. They do not operate OS selection handles.

Pass `--actions` to both `report.ts` and `verify.ts` below to include and require
the **Reply actions** tab. Collect both browsers at each zoom in the report. The
tab pairs keyboard and touch captures from Weave and links to the relevant cases.
Use `#actions/replayed-jump` for a direct link. The paired T3 examples stay under
**Compare**. A failed run invalidates its index. The report checks the build,
fixture, action script, scale, browser and PNG hashes before embedding the images.

### Check files, media and change review

After the reading and action runs, add the same two browsers and zoom levels for
[destinations](destination-checks.ts). Leave out `--tick` when collecting only
actual size. Keep all runs on the same revision.

```sh
for engine in chromium webkit; do
  bun --no-install scripts/thread-parity/weave.ts --browser "$engine" --out "$OUT" --destinations
  bun --no-install scripts/thread-parity/weave.ts --browser "$engine" --out "$OUT" --destinations --tick
done
```

Use `--destinations` in place of `--actions` on **both** review commands below.
This requires the original actions and the additional checkpoints. Try
`#actions/permission`, `#actions/git-file`, `#actions/git-image`,
`#actions/replay` and `#actions/stale`. Selecting a case goes back to its
upstream exercise. Each screenshot records one step of a longer assertion.

The [fixture](destinations.tsx) mounts the real Thread view with an isolated
controller. It records calls and never touches a live Thread or checkout.
The harness rejects external requests and verifies the original image and
binary downloads. The WAV is generated silence. [sample.webm](media/sample.webm)
is a six-frame VP8 test card made from solid rectangles, with no audio track.
The browser checks use the download link. Verify the system picker on a device
separately. The [phase 3 notes](../../../docs/research/2026-12-15-thread-destinations.md)
describe the earlier Host path. For current grants and replay see the
[native contract](../../../docs/specs/wve-309-thread-v2.md#private-resources).

## Visuals and native Threads

From `app/`, run the focused keyboard and touch exercises with each
browser at actual size and one Mac zoom step. Use a separate output directory
for each run if you want to retain earlier captures.

```sh
for browser in webkit chromium; do
  bun scripts/thread-parity/weave.ts --browser "$browser" --out "$OUT" --visuals
  bun scripts/thread-parity/weave.ts --browser "$browser" --out "$OUT" --visuals --tick
done
```

The historical scenes isolate reading order, saved versions, fallback and
interaction. Also run `bun run build` and `bun run ui:check --flow rich`
with `--browser webkit` and `--browser chromium`. The latter checks use the
production shell and synthetic native frames, including file review and child
navigation. The [authority tests](../../../durable/test/publications.test.ts)
check data access and restart behavior independently.

When the base scenes, action, destination and Visual captures are all
present at both scales, include all three interaction sets in the review.
The two extra switches imply `--actions`. Pass `--weave-tests run.json` to
the report for a Vitest JSON run and `--weave-retry retry.json` for an
optional rerun. The report keeps both results.

```sh
bun scripts/thread-parity/report.ts --captures "$OUT" --out "$OUT/review" --destinations --visuals
bun scripts/thread-parity/verify.ts "$OUT/review" --destinations --visuals
```

## Add the T3 reference

If you have a trusted archive from a previous run with the same corpus and nightly, extract
its `t3-chromium/` directory directly under `$OUT`. The directory contains `results.json`
and the matching PNGs. Skip the upstream setup and pass just `--captures "$OUT" --out "$OUT/review"`
to `report.ts`. The offline check still applies. To create such an archive after a complete
run, use `(cd "$OUT" && zip -q reference.zip t3-chromium/{results.json,*.png})` in Bash or Zsh.

Use a disposable, unmodified checkout of the exact tag matching the desktop release. Use Node 26.14.0, pnpm 12.26.0, Bun 1.4.3 and the two workspaces' own lockfiles for these pins. The tools never install packages or launch the installed T3 app themselves. Commands below assume those tools are on `PATH`. Allow room for a second dependency tree. Keep your pnpm store on the build volume.

```sh
T3="$OUT/t3code"
git clone --depth 1 --branch v0.1.17-nightly.20261212.6120 https://github.com/pingdotgg/t3code.git "$T3"
git -C "$T3" fetch --depth 1 origin d199c1462746bb29d7782f05965a74395d5400a9
(
  cd "$T3"
  pnpm --filter @t3tools/web... --filter t3... --filter @t3tools/monorepo \
    --filter @t3tools/desktop... --filter @t3tools/mobile... \
    --filter @t3tools/mobile-nitro... --filter @t3tools/evals... \
    install --frozen-lockfile --ignore-scripts
)
# T3 pins a second Playwright revision in apps/desktop.
node "$T3/apps/desktop/node_modules/playwright-core/cli.js" install chromium --only-shell
bun --no-install scripts/thread-parity/report.ts --checkout "$T3"
bun --no-install scripts/thread-parity/t3.ts --checkout "$T3" --out "$OUT"
```

This run used the same CLI from a standalone `playwright-core@1.64.1`. If you isolate `PLAYWRIGHT_BROWSERS_PATH`, use the same value for the install and T3 runs, then restore the Weave version before the Weave commands. `report.ts --checkout` uses `git cat-file` to verify every pinned reference and final line against all three commits. A shallow Weave clone needs the pinned Weave commit too.

The collector creates a random temporary test directory and a new sibling of the upstream timeline suite. It reuses that suite's setup and builders without modifying tracked files. It removes both temporary inputs on exit. Upstream Vitest starts its normal local test transport. Discovery warnings about the test origin's missing environment are expected. Leave installed sessions out of the run. Use one T3 browser command at a time.

### Compare one tick up

After collecting both apps at actual size, run the same inputs again with
`--tick` in the same output directory. The report then offers a Zoom selector
for every example, layout, engine and intermediate state. Keep all three
`*-tick` directories together. Omit all three for a single-scale report.

```sh
bun --no-install scripts/thread-parity/t3.ts --checkout "$T3" --out "$OUT" --tick
for engine in chromium webkit; do
  bun --no-install scripts/thread-parity/weave.ts --browser "$engine" --out "$OUT" --tick
  bun --no-install scripts/thread-parity/weave.ts --browser "$engine" --out "$OUT" --tick --actions
done
```

The [scale](zoom.ts) matches one half-level of Electron zoom, about 109.54%.
The browser probes divide the viewport including its gutters by this scale
and increase device pixel density by the same factor. This tests reflow in
a fixed display area. A rounded viewport can change the PNG width by one pixel.
T3 uses a temporary sibling configuration with the same upstream settings and
a scaled Playwright context. For actual Mac menu actions and renderings, use
the separate native checks below.

## Include upstream tests and Weave integration evidence

```sh
# Optional. The named suites can also be run individually with --suite <name>.
# Set T3CODE_TEST_HEADLESS_SHELL to the T3 Playwright chrome-headless-shell executable
# to include the two live local isolation checks. Otherwise the reference skips them.
mkdir -p "$OUT/mock-electron"
ELECTRON_OVERRIDE_DIST_PATH="$OUT/mock-electron" \
  bun --no-install scripts/thread-parity/suites.ts --checkout "$T3" --out "$OUT"

# Build the matching dev Host, holder, Dispatcher and fake agents from this checkout.
(cd .. && cargo build --locked)
bun run test --maxWorkers=1 --reporter=default --reporter=json --outputFile.json="$OUT/app.json"
bun run build
bun run ui:check --browser chromium --out "$OUT/ui-chromium"
bun run ui:check --browser webkit --out "$OUT/ui-webkit"
```

The suite selector records the exact relative test paths beside each Vitest JSON. It checks that every selected file ran. The groups are `shared`, `provider`, `client`, `server`, `assets`, `history`, `unit`, `browser`, `registration`, `workspace`, `workspace-browser`, `desktop`, `citations`, `adapters`, `grading`, `mobile` and `nitro`. They cover the renderer, application state, service, tool, shell, provider transports and both mobile implementations. The mobile suites run upstream JavaScript tests with the project's unit and React configurations. The grading suite exercises the evaluator on scripted inputs. Desktop tests mock Electron. With an install that skips lifecycle scripts, point `ELECTRON_OVERRIDE_DIST_PATH` at an empty disposable directory for the mocked desktop run to avoid a binary download. No mobile runtime or real provider is required. Respect the [dev stack isolation instructions](../../AGENTS.md) for the app tests and check the Host-dependent files actually ran. The two `ui:check` runs are separate whole-app checks with their own screenshots.

The December run used a Linux control for the asset tests. The deep-path fixture needs
over 3,200 bytes before the filename. Check `getconf PATH_MAX /tmp` on each test host.
In an isolated Linux copy of this release with the same server dependencies, run the two
files unchanged from `apps/server/`. Supply the saved result with `--linux-assets <json>`.
It appears as a rerun and leaves the original Mac outcome intact.

```sh
node_modules/.bin/vp test run src/assets/AssetAccess.test.ts src/assets/AttachmentUpload.test.ts \
  --maxWorkers=1 --reporter=default --reporter=json --outputFile.json=/tmp/assets-run.json
```

### Calibrate a Mac zoom step

To reproduce the browser-engine measurement with the T3 pin, use its Electron 44.10.1 binary or a disposable matching Electron installation. An install with lifecycle scripts disabled may have no binary. The check opens one hidden 1,000 × 720 window on a local synthetic paragraph. The T3 application and user profile stay out of the process.

```sh
ELECTRON="$T3/apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"
env -u ELECTRON_RUN_AS_NODE "$ELECTRON" --user-data-dir="$(mktemp -d "$OUT/electron.XXXXXX")" \
  "$PWD/scripts/thread-parity/desktop-scale.cjs" > "$OUT/desktop-scale.json"
```

### Check Weave on Mac

Run from `app/` with Xcode's command line tools, the repository's Rust toolchain and
a logged-in Mac desktop. Use a writable output directory outside the checkout.

```sh
bun --no-install scripts/thread-parity/mac-zoom.ts --out "$OUT"
```

The [runner](mac-zoom.ts) builds Ghostty, the web client and the debug Tauri library with
embedded assets. It links the same entry point with a [test observer](mac-zoom.m)
in a temporary, ad hoc signed bundle. Four fixture windows appear in succession.
AppKit receives the menu selections and key events inside that process. It needs no
Accessibility or Screen Recording permission, installed Weave, paired device or T3 checkout.
The four launches share a fresh bundle identifier so WebKit can restore the scale.
The runner removes the test bundle and its WebKit store. The normal app contains no observer.

Keep the resulting `mac-zoom-*/` folder. For each launch the JSON input lists the
actions and expected steps. Each JSONL log starts with the actual menu bindings
and continues with window points, WebKit scale, CSS and backing pixel measurements.
Compare the `thread-reference` and `thread-tick` PNGs, then `thread-small` for a
smaller window. Check `markdown-normal` and `markdown-up`, then `markdown-settings` and
`markdown-dialog`. The pictures show the webview. The positions of the native
window buttons come from AppKit and are checked separately.

The Session fixture tests Block focus, the actual terminal canvas and text preferences.
It has no running terminal program. For a live check, use a disposable terminal in
a Session, run `stty size`, press ⌘= and run it again. Press ⌘⌥=, ⌘⌥0 and ⌘0, checking
the size each time. Expect a smaller grid after each enlargement and both previous sizes
in reverse order. Keep the same Block and window size. Also run
`bun run mac:terminal-check -- --isolated` against a built app and matching debug
Host and holder for snapshot, resize and live output regressions.

## Make a review

```sh
bun --no-install scripts/thread-parity/report.ts --checkout "$T3" \
  --captures "$OUT" --out "$OUT/review" --weave-tests "$OUT/app.json" --actions
bun --no-install scripts/thread-parity/verify.ts "$OUT/review" --actions
```

Omit both `--actions` flags for a rendering-only review. Omit `--weave-tests` if you skipped the app tests. Supply only results from the same build as the captures. The files in Vitest JSON do not record Git revisions. The suite results are optional as a group. Keep failed results and supply focused reruns separately with `--weave-retry <json>` or `--t3-retry <json>`. Keep the same workspace-relative test paths. For example the December rerun used `node_modules/.bin/vp test run src/components/files/FilePreviewPanel.browser.test.tsx --maxWorkers=1 --browser.connectTimeout=300000 --reporter=json --outputFile.json="$OUT/retry.json"` from T3's `apps/web`. A reported failure stays visible. The report refuses missing captures, mismatched input fingerprints, stale pins, wrong widths and failed fixture invariants.

Open `review.html` directly. Recommended delivery order on the overview groups cases into six suggested changes. Filter within one of those groups or click Clear for the entire ledger. Use the overview to pick a group or try `#visual`, `#turn`, `#paths`, `#R13`, `#trials` and `#runs`. Choose the Weave browser, width, stage and exact input. Click the image to inspect it at the original size. A shaded measurement indicates a difference. The casebook decides whether that matters. Inspect the pinned evidence for the precise action to perform. For a manual trial, record the device, exact builds, agent, settings, actual outcome and evidence. Export the review as JSON before closing. Local file storage varies by browser. The export includes notes and results, so keep private content out of it. Import checks the candidate and reference commits, casebook, fixtures and recorded observations for modified builds. `evidence.json` contains the source index, measured structure and a test summary, excluding the PNGs. `verify.ts` exercises the offline report, filters, example navigation, responsive layout and review round-trip in two new browser contexts.

## Evidence boundaries

- [Samples](samples.ts) run through actual message content components. Every step appends to a stable message. The last result is compared with a fresh, complete mount. This catches lost text, structure or controls. It does not test every keystroke, history request or frame of an animation.
- [Scenes](scenes.ts) add mounted timelines. For `turn`, Weave follows the recorded `narrate` journal, with time fixed two seconds into the live phase. T3 receives the same utterances and four generic work entries. The harness activates each real work disclosure. For `visual`, T3 projects a completed dynamic tool, uses its HTML bootstrap and real frame with a local Blob replacing the asset grant. Weave receives ordinary historical tool metadata and leaves it inert. In the separate `published` comparison, Weave receives a typed Visual and a scripted revision read. The [native checks](../../../docs/research/2026-12-17-native-thread-visuals.md) exercise publication, persistence and owner reads through Pi.
- [Invariants](inspect.js) check containment, inactive prose, replay and sample-specific content. [Measurements](measurements.ts) detect affordances without operating them. For example a Copy button can exist and still copy the wrong string. Width and theme are paired. If isolating the influence of theme, add the two opposite combinations to `layouts` and recapture both sides.
- Measurements are CSS layout observations in reduced motion. Avoid comparing wall times from two loaded test processes. The mobile-sized fixture is a narrow Block. Verify native keyboard, gestures, VoiceOver, native zoom, offline behavior and authorization separately. The trial prompts are manual. This tooling never sends a model request.
- To change the baseline, update the pinned references in the Markdown and in [casebook.ts](casebook.ts) and [reference.ts](reference.ts). Re-read the upstream setup and the production call sites. Update case IDs only by appending to their area. Preserve the previous review and run the new corpus in a clean output directory.
