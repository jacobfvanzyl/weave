import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Plugin } from 'vite';

const source = (path: string) => fileURLToPath(new URL('../' + path, import.meta.url));

/**
 * One fixed viewer for app and preview. No interpolation of tool inputs, client
 * credentials or scripts from a Thread. The script hash covers only our bundle.
 */
export async function visualTemplate() {
  const bundle = await build({
    entryPoints: [source('src/visual/viewer.ts')], write: false, bundle: true,
    minify: true, target: 'es2022', platform: 'browser', format: 'iife', charset: 'ascii',
    legalComments: 'inline', loader: { '.wasm': 'binary', '.guest.js': 'text' },
  });
  const script = bundle.outputFiles[0].text;
  if (/<\/script/i.test(script)) throw new Error('Unsafe embedded script terminator');
  const hash = createHash('sha256').update(script).digest('base64');
  const policy = [
    "default-src 'none'", "script-src 'sha256-" + hash + "' 'wasm-unsafe-eval'",
    "style-src 'unsafe-inline'", "img-src data:", "font-src data:", "connect-src 'none'",
    "object-src 'none'", "frame-src 'none'", "worker-src 'none'", "form-action 'none'", "base-uri 'none'",
  ].join('; ');
  const font = await readFile(source('node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'));
  const theme = await readFile(source('src/theme.css'), 'utf8');
  return `<!doctype html><html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
${theme}
:root{--chart-6:#fab387}
:root[data-theme='light']{--chart-1:#8839ef;--chart-2:#4658bc;--chart-3:#18788a;--chart-4:#318421;--chart-5:#a95c00;--chart-6:#c0392b}
@font-face{font-family:Geist;src:url(data:font/woff2;base64,${font.toString('base64')});font-weight:100 900}
:root{color:var(--foreground);background:transparent;font:14px/1.5 Geist,system-ui,sans-serif;
--font-sans:Geist,system-ui,sans-serif;--font-mono:ui-monospace,monospace}
body{margin:0;display:flow-root;overflow-wrap:anywhere}
button,select,input,textarea{font:inherit;color:inherit;accent-color:var(--chart-1)}
a[role=link]{text-decoration:underline;color:var(--chart-1);cursor:pointer}
img,svg,canvas{max-width:100%}pre,code{font-family:var(--font-mono)}
</style></head><body><script>${script}</script></body></html>`;
}

export function visualViewer(): Plugin {
  return {
    name: 'weave-visual',
    configureServer(server) {
      server.middlewares.use('/assets/visual.html', async (_request, response, next) => {
        try {
          response.setHeader('Content-Type', 'text/html; charset=utf-8');
          response.end(await visualTemplate());
        } catch (error) { next(error); }
      });
    },
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'assets/visual.html', source: await visualTemplate() });
    },
  };
}
