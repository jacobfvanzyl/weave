// Live browser engines, separate pages. Only the shell gets a simulated native bridge.
// Requests are fulfilled from files. Only loopback fixtures and temporary profiles.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv from "ajv";
import formats from "ajv-formats";
import { chromium, webkit } from "playwright-core";

for (const candidate of ["wk", "cef"]) {
  // Both released schemas contain an escaped colon in the product-name pattern.
  const ajv = formats(new Ajv({ strict: false, unicodeRegExp: false }));
  for (const bits of [8, 32]) {
    ajv.addFormat("uint" + bits, { type: "number", validate: n => Number.isInteger(n) && n >= 0 && n < 2 ** bits });
  }
  const schema = JSON.parse(await readFile("node_modules/cli-" + candidate + "/config.schema.json"));
  const config = JSON.parse(await readFile(candidate + "/src-tauri/tauri.conf.json"));
  assert.ok(ajv.validate(schema, config), ajv.errorsText());
  assert.deepEqual(config.app.security.capabilities, [
    { identifier: "shell-only", webviews: ["shell"], permissions: ["allow-control"] },
  ]);
  assert.deepEqual(config.app.windows, []);
  assert.equal(config.identifier, "com.veezee.browserzero." + candidate);
  console.log(candidate, "CLI schema and shell-only capability configuration passed");
}

const home = "http://127.0.0.1:43841/";
const app = "http://127.0.0.1:43842/";
const review = await readFile("fixture/review.js", "utf8");
const assets = new Map([
  [app, "dist/index.html"], [app + "main.js", "dist/main.js"], [app + "main.css", "dist/main.css"],
  [home, "fixture/index.html"], [home + "details", "fixture/index.html"],
  [home + "page.js", "fixture/page.js"], [home + "export", "fixture/sample.txt"],
]);

// The engines download via a separate request that route.fulfill cannot reliably intercept.
const server = createServer(async (req, res) => {
  const file = assets.get(home.slice(0,-1) + req.url);
  if (!file || req.headers.host !== "127.0.0.1:43841" || req.method !== "GET") {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Frame-Options", "DENY");
  const mime = { js: "text/javascript", html: "text/html; charset=utf-8", txt: "application/octet-stream" };
  res.setHeader("Content-Type", mime[file.split(".").at(-1)]);
  res.end(await readFile(file));
});
await new Promise((resolve, reject) => server.once("error", reject).listen(43841, "127.0.0.1", resolve));

async function exercise(engine) {
  const dir = await mkdtemp(join(tmpdir(), "wve384-"));
  const live = new Set();
  async function launch(label) {
    const context = await engine.launchPersistentContext(join(dir, label), {
      headless: true,
      ...(engine === chromium ? { chromiumSandbox: true } : {}),
      acceptDownloads: true, downloadsPath: dir, serviceWorkers: "block",
      viewport: { width: 1120, height: 760 },
    });
    live.add(context);
    context.setDefaultTimeout(5000);
    await context.route("**/*", route => {
      const url = route.request().url();
      const file = assets.get(url);
      if (!file) return route.abort();
      return url.startsWith(home) ? route.continue() : route.fulfill({ path: file });
    });
    const page = context.pages()[0] ?? await context.newPage();
    if (label !== "shell") await page.goto(home);
    return page;
  }
  async function quit() {
    await Promise.all([...live].map(ctx => ctx.close()));
    live.clear();
  }
  const read = page => page.locator("#identity").textContent();
  const evaluate = page => page.evaluate(review);
  const click = (page, name) => page.getByText(name, { exact: true }).click();
  const check = async (page, name) => assert.equal(await read(page), "Storage " + name + " · Cookie account=" + name);

  try {
    const a = await launch("a");
    const b = await launch("b");
    console.log(engine.name(), a.context().browser()?.version(), await a.evaluate(() => navigator.userAgent));
    await click(a, "Lake");
    assert.equal(await read(b), "Storage empty · Cookie empty");
    await click(b, "Fern");
    await check(a, "Lake");
    await check(b, "Fern");
    assert.equal(await evaluate(b), false);
    await click(a, "Details");
    await a.waitForURL(home + "details");
    assert.equal(await evaluate(a), false);
    assert.equal(b.url(), home);
    await a.goBack();
    await a.goForward();
    assert.equal(a.url(), home + "details");
    await a.goBack();
    await a.reload();
    await check(a, "Lake");
    if (engine === chromium) {
      // Playwright's pipe only. No TCP debugger and no CEF-specific claim.
      const tools = await a.context().newCDPSession(a);
      const result = await tools.send("Page.getFrameTree");
      assert.equal(result.frameTree.frame.url, home);
      assert.equal(result.frameTree.childFrames?.length ?? 0, 0);
      await tools.detach();
      console.log("  Chromium per-page DevTools protocol frame query passed");
    }
    await click(a, "Probe shell access");
    assert.equal(await a.locator("#result").textContent(), "No invoke bridge");
    const [popup] = await Promise.all([a.waitForEvent("popup"), click(a, "Popup")]);
    await popup.waitForURL(home + "details");
    await check(popup, "Lake");
    await popup.close();
    const [download] = await Promise.all([a.waitForEvent("download"), click(a, "Download")]);
    assert.equal(await readFile(await download.path(), "utf8"), await readFile("fixture/sample.txt", "utf8"));
    await download.delete();
    console.log("  independent pages, navigation, denied agent cases, popup and download fixture passed");

    const shell = await launch("shell");
    const log = [];
    const errors = [];
    shell.on("pageerror", e => errors.push(e.message));
    await shell.exposeFunction("dispatch", async (command, { request }) => {
      assert.equal(command, "control");
      log.push(request);
      if (request.kind === "review") {
        assert.equal(await evaluate(a), true);
        return "Reviewed";
      }
      return "Simulated native bridge";
    });
    await shell.addInitScript(() => { window.__TAURI_INTERNALS__ = { invoke: window.dispatch }; });
    await shell.goto(app);
    const bounds = () => log.filter(r => r.kind === "layout").at(-1)?.bounds;
    const wait = async predicate => {
      for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise(r => setTimeout(r, 25));
      }
      assert.fail(JSON.stringify({ last: log.at(-1), errors }));
    };
    await wait(() => bounds()?.[0].x < bounds()?.[1].x);
    const width = bounds()[0].width;
    await click(shell, "Swap");
    await wait(() => bounds()[0].x > bounds()[1].x);
    await shell.setViewportSize({ width: 900, height: 650 });
    await wait(() => bounds()[0].width < width);
    await click(shell, "Stack");
    await wait(() => bounds()[0].y > bounds()[1].y);
    await shell.getByLabel("Split").press("End");
    await wait(() => bounds()[1].height > bounds()[0].height);
    await shell.setViewportSize({ width: 820, height: 540 });
    await click(shell, "Side by side");
    await wait(() => bounds()[0].width < 320 && bounds()[0].x > bounds()[1].x);
    assert.equal(await shell.evaluate(() => Array.from(document.querySelectorAll("article nav"))
      .every(nav => nav.scrollWidth <= nav.clientWidth)), true);
    const shortcut = detail => shell.evaluate(id => window.dispatchEvent(new CustomEvent("focus-block", {detail:id})), detail);
    await shortcut("b");
    await wait(() => log.some(r => r.action === "focus" && r.block === "b"));
    await click(shell, "Agent review…");
    await shell.getByRole("dialog").waitFor();
    assert.equal(bounds(), null);
    const before = log.length;
    await shortcut("a");
    await shell.keyboard.press("Escape");
    await wait(() => Boolean(bounds()));
    assert.ok(log.slice(before).every(r => r.kind === "layout"));
    assert.equal(await a.locator("#reviewed").isChecked(), false);
    await click(shell, "Agent review…");
    await click(shell, "Approve once");
    await wait(() => log.some(r => r.kind === "review") && Boolean(bounds()));
    assert.equal(log.filter(r => r.kind === "review").length, 1);
    assert.equal(await a.locator("#reviewed").isChecked(), true);
    assert.equal(await b.locator("#reviewed").isChecked(), false);
    assert.equal(await evaluate(a), true);
    assert.deepEqual(errors, []);
    console.log("  React geometry, modal and focus requests (simulated IPC), approved A-only effect passed");
    await quit();
    const againA = await launch("a");
    const againB = await launch("b");
    await check(againA, "Lake");
    await check(againB, "Fern");
    console.log("  persistent cookie and localStorage after browser restart passed");
  } finally {
    await quit();
    await rm(dir, { recursive: true, force: true });
  }
}
for (const engine of [webkit, chromium]) {
  try { await exercise(engine); }
  catch (error) { console.error(engine.name(), error); process.exitCode = 1; }
}
server.close();
