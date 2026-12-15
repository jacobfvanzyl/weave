import { useEffect, useRef, useState } from 'react';
import { LinkConfirmation } from '@/components/external-link';
import type { Visual } from '@/chat/transcript-types';

function palette() {
  const root = document.documentElement;
  return { dark: root.dataset.theme !== 'light', mocha: root.dataset.theme === 'mocha' };
}

function external(value: unknown) {
  if (typeof value !== 'string' || value.length > 4096) return;
  try {
    const url = new URL(value);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch { /* Ignore messages outside the viewer contract. */ }
}

export function VisualFrame({ visual, html, onError, onEscape, onWarning, zoom = 1 }: {
  visual: Visual;
  html: string;
  onError(): void;
  onWarning(): void;
  onEscape?(): void;
  zoom?: number;
}) {
  const [height, setHeight] = useState(visual.height ?? 200);
  const [url, setUrl] = useState('');
  const port = useRef<MessagePort | null>(null);
  const ready = useRef(false);
  const events = useRef({ onError, onEscape, onWarning });
  events.current = { onError, onEscape, onWarning };

  useEffect(() => {
    const timer = window.setTimeout(() => { if (!ready.current) events.current.onError(); }, 10_000);
    const observer = new MutationObserver(() => port.current?.postMessage({ kind: 'theme', ...palette() }));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme', 'class', 'style'] });
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      port.current?.close();
      port.current = null;
    };
  }, []);

  const fitted = Math.min(4000, Math.max(1, height));
  // WebKit applies CSS zoom to an iframe's contents and its viewport differently.
  // Lay out at the available unscaled width, then scale the complete coordinate
  // space, including pointer targets, into a slot of the exact painted height.
  return (
    <>
      <div className="w-full overflow-clip" style={{ height: Math.ceil(fitted * zoom) }}>
        <iframe title={visual.title + ', revision ' + visual.revision}
          src="./assets/visual.html" sandbox="allow-scripts" referrerPolicy="no-referrer"
          allow="camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'; payment 'none'"
          className="block origin-top-left border-0"
          style={{ height: fitted, width: 100 / zoom + '%', transform: zoom === 1 ? undefined : 'scale(' + zoom + ')' }}
          onError={onError}
          onLoad={event => {
            const target = event.currentTarget.contentWindow;
            // Never resend a page to a navigated frame. No window message listener,
            // global app bridge, URL parameter or access to the main document.
            if (!target || port.current) return onError();
            const channel = new MessageChannel();
            port.current = channel.port1;
            channel.port1.onmessage = ({ data }) => {
              switch (data?.kind) {
                case 'size':
                  if (Number.isSafeInteger(data.height) && data.height > 0) setHeight(Math.min(4000, data.height));
                  break;
                case 'link': {
                  const requested = external(data.url);
                  if (requested) setUrl(requested);
                  break;
                }
                case 'ready': ready.current = true; break;
                case 'escape': events.current.onEscape?.(); break;
                case 'error': events.current.onError(); break;
                case 'warning': events.current.onWarning(); break;
              }
            };
            target.postMessage({ kind: 'visual', html, caption: visual.title, ...palette() }, '*', [channel.port2]);
          }}
        />
      </div>
      {url && <LinkConfirmation isOpen url={url} onClose={() => setUrl('')} />}
    </>
  );
}
