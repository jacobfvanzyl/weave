import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useSoftKeyboard } from '@/app/use-soft-keyboard';
import type { ProcessInfo } from '@/host/native-threads';
import type { Page, ProcessView } from '@/host/process-view';
import { acceptsInput } from '@/host/process-view';
import { loadFontSize, onFontSize } from '@/terminal/terminals';
import { FAMILY, terminalRuntime } from '@/terminal/web/runtime';
import { TerminalView } from '@/terminal/web/view';
import { TerminalKeyBar } from '../terminal-key-bar';
import { Button } from '../ui/button';
import { Spinner } from '../ui/spinner';

type PageSink = (page: Page) => void;
const bytes = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

// The page may arrive before Ghostty, or while the app is switching devices.
// Bound the local tail as well as the server's log, independent of the Session.
export class OutputBuffer {
  #pages: Page[] = [];
  #sink?: PageSink;
  #size = 0;
  push = (page: Page) => {
    if (this.#sink) return this.#sink(page);
    if (page.screen !== null || page.gap) {
      this.#pages = [];
      this.#size = 0;
    }
    if (!page.output.length && page.screen === null && !page.gap) return;
    this.#pages.push(page);
    this.#size += page.output.reduce((n, c) => n + c.data.length, 0);
    while (this.#size > 128 * 1024 && this.#pages.length > 1) {
      this.#size -= this.#pages.shift()!.output.reduce((n, c) => n + c.data.length, 0);
      this.#pages[0] = { ...this.#pages[0], gap: true };
    }
  };
  follow(sink: PageSink) {
    this.#sink = sink;
    this.#pages.forEach(sink);
    this.#pages = [];
    this.#size = 0;
    return () => {
      if (this.#sink === sink) this.#sink = undefined;
    };
  }
}

export function Output({ buffer }: { buffer: OutputBuffer }) {
  const [text, write] = useState('');
  const end = useRef(true);
  const log = useRef<HTMLPreElement>(null);
  useEffect(() => {
    const decoder = new TextDecoder();
    return buffer.follow(({ gap, output, screen }) => {
      if (!gap && !output.length && screen === null) return;
      if (gap) decoder.decode();
      const append = screen ?? output.map((c) => decoder.decode(bytes(c.data), { stream: true })).join('');
      write((old) => ((gap ? '[Earlier output unavailable]\n' : old) + append).slice(-65536));
    });
  }, [buffer]);
  useLayoutEffect(() => {
    if (end.current && log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [text]);
  return (
    <pre
      ref={log}
      aria-label='Command output'
      tabIndex={0}
      className='min-h-0 flex-1 overflow-auto bg-muted/30 p-4 font-mono text-xs/relaxed whitespace-pre-wrap wrap-anywhere select-text'
      onScroll={(e) => {
        const el = e.currentTarget;
        end.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
      }}
    >
      {text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')}
    </pre>
  );
}

export function Screen({ info, observer, buffer }: { info: ProcessInfo; observer: ProcessView; buffer: OutputBuffer }) {
  const host = useRef<HTMLDivElement>(null);
  const fontSize = useSyncExternalStore(onFontSize, loadFontSize);
  const [view, setView] = useState<TerminalView>();
  const [error, fail] = useState<string>();
  const [focused, focus] = useState(false);
  const [control, hold] = useState(false);
  const keyboard = useSoftKeyboard();
  const current = useRef(info);
  current.current = info;
  const writer = useRef(false);
  const [fitting, fit] = useState(0);
  const cols = info.columns ?? 100;
  const rows = info.rows ?? 30;
  const observing = () => current.current.controller !== null || !acceptsInput(current.current) || !writer.current;
  useEffect(() => {
    if (!host.current) return;
    let disposed = false;
    let made: TerminalView | undefined;
    let unsubscribe: (() => void) | undefined;
    const decoder = new TextDecoder();
    void terminalRuntime()
      .then(({ ghostty }) => {
        if (disposed || !host.current) return;
        const term = new TerminalView(host.current, ghostty, {
          family: FAMILY,
          fontSize: loadFontSize(),
          open() {},
          focused: focus,
          observing,
          controlUsed: () => hold(false),
          input(data) {
            if (!acceptsInput(current.current)) return;
            writer.current = true;
            observer.type(decoder.decode(data));
            fit((n) => n + 1);
          },
          fit() {
            if (!observing()) fit((n) => n + 1);
          },
        });
        made = term;
        setView(term);
        unsubscribe = buffer.follow((page) => {
          const size = { cols: page.process.columns ?? 100, rows: page.process.rows ?? 30 };
          if (page.screen !== null || page.gap)
            term.restore({ kind: 'vt', size, bytes: new TextEncoder().encode(page.screen ?? '') });
          for (const chunk of page.output) term.write(bytes(chunk.data));
        });
      })
      .catch((e) => {
        if (!disposed) fail(String(e));
      });
    return () => {
      disposed = true;
      unsubscribe?.();
      made?.dispose();
    };
  }, [buffer, observer]);
  useEffect(() => {
    view?.setFontSize(fontSize);
  }, [view, fontSize]);
  useEffect(() => {
    view?.resized({ cols, rows });
  }, [view, cols, rows]);
  useEffect(() => {
    if (info.controller !== null) writer.current = false;
    if (!view || observing()) return;
    const timer = setTimeout(() => {
      if (!observing()) void observer.fit(Math.min(500, view.fits.cols), Math.min(300, view.fits.rows));
    }, 180);
    return () => clearTimeout(timer);
  }, [view, fitting, observer, info.controller, info.epoch]);
  if (error)
    return (
      <>
        <p role='alert' className='p-2 text-xs'>
          Terminal unavailable. Showing text output. {error}
        </p>
        <Output buffer={buffer} />
      </>
    );
  return (
    <>
      <div
        ref={host}
        data-slot='page-terminal'
        role='group'
        aria-label={'Terminal ' + info.name}
        className='relative min-h-0 min-w-0 flex-1 overflow-hidden bg-[#1e1e2e]'
      >
        {!view && <Spinner className='m-3 text-white' aria-label='Loading Terminal' />}
      </div>
      {view && focused && keyboard && acceptsInput(info) && (
        <TerminalKeyBar
          control={control}
          press={(key) => {
            if (key === 'Hide') view.blur();
            else if (key === 'Control') {
              view.holdControl(!control);
              hold(!control);
            } else view.press(key);
          }}
        />
      )}
      {view && !focused && acceptsInput(info) && (
        <Button size='sm' variant='ghost' className='absolute right-2 bottom-2 bg-background' onClick={() => view.focus()}>
          Keyboard
        </Button>
      )}
    </>
  );
}
