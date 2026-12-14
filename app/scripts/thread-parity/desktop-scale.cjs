// Optional calibration in the version of Electron pinned by T3. This deliberately loads
// only a synthetic paragraph. The T3 window and menu tests exercise the actual handlers.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');

async function checkScale() {
  assert(app.commandLine.getSwitchValue('user-data-dir'), 'Use a fresh --user-data-dir.');
  assert.equal(process.versions.electron, '44.10.1');
  app.dock?.hide();
  await app.whenReady();
  const window = new BrowserWindow({
    show: false, width: 1000, height: 720, useContentSize: true,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const view = window.webContents;
  const html = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <style>body { margin: 0; font: 14px/22.75px -apple-system }</style><div>Reading a reply</div>`;
  await view.loadURL('data:text/html,' + encodeURIComponent(html));

  const readings = [];
  for (const [action, step] of [['reset', 0], ['in', 1], ['in', 2], ['out', 1], ['reset', 0], ['out', -1], ['reset', 0]]) {
    // apps/desktop/src/window/DesktopWindow.ts, zoomWindow.
    view.setZoomLevel(action === 'reset' ? 0 : view.getZoomLevel() + (action === 'in' ? 0.5 : -0.5));
    const layout = await view.executeJavaScript(`new Promise((resolve) => requestAnimationFrame(() =>
      requestAnimationFrame(() => resolve({ dpr: devicePixelRatio, width: innerWidth,
        line: document.querySelector('div').getBoundingClientRect().height }))))`);
    const factor = view.getZoomFactor();
    assert(Math.abs(factor - 1.2 ** (step / 2)) < 1e-7);
    assert(Math.abs(layout.width * factor - 1000) < 2);
    assert(Math.abs(layout.line - 22.75) < 0.1);
    readings.push({ action, step, factor, ...layout });
  }
  window.destroy();
  console.log(JSON.stringify({ electron: process.versions.electron, readings }, null, 2));
}
checkScale().then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});
