import { populate } from './page';
import { runScripts } from './scripts';
import { observePage } from './measure';

function palette(theme: Record<string, string>, dark = false) {
  const root = document.documentElement;
  root.style.colorScheme = dark ? 'dark' : 'light';
  root.classList.toggle('dark', dark);
  for (const [key, value] of Object.entries(theme ?? {})) {
    if (/^--[\w-]+$/.test(key) && typeof value === 'string') root.style.setProperty(key, value);
  }
}

// The frame has an opaque origin. Accept one dedicated port from the parent
// which created it. The document never receives this port or the parent window.
window.addEventListener('message', async function start(event) {
  const [port] = event.ports;
  if (event.source !== parent || !port || event.data?.kind !== 'visual') return;
  window.removeEventListener('message', start);
  try {
    const { html, theme, dark } = event.data;
    palette(theme, dark);
    port.onmessage = ({ data }) => {
      if (data?.kind === 'theme') palette(data.theme, data.dark);
    };
    const scripts = populate(document.body, html, url => port.postMessage({ kind: 'link', url }));
    if (scripts.length) {
      await runScripts(scripts, text => port.postMessage({ kind: 'warning', text }));
    }
    window.addEventListener('keydown', event => {
      if (event.isTrusted && event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !event.repeat) {
        port.postMessage({ kind: 'escape' });
      }
    });
    await Promise.allSettled(Array.from(document.images, image => image.decode()));
    await document.fonts.ready;
    observePage(port);
    port.postMessage({ kind: 'ready' });
  } catch {
    port.postMessage({ kind: 'error', text: 'Unable to show this Visual.' });
  }
});
