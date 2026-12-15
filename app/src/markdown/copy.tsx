import { useCallback, useEffect, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AlertCircleIcon, Copy01Icon, Tick02Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { cn } from '@/lib/utils';

type Result = { ok: boolean; label: string };

/** Keep feedback on the control that initiated the write, even with several replies on screen. */
export function useCopy() {
  const [result, setResult] = useState<Result>();
  const current = useRef(0);
  useEffect(() => {
    if (!result) return;
    const timer = setTimeout(() => setResult(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [result]);

  async function copy(text: string, label = 'Copied', format: 'text' | 'html' = 'text') {
    const attempt = ++current.current;
    try {
      if (format === 'html' && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
        try {
          await navigator.clipboard.write([new ClipboardItem({
            'text/plain': new Blob([text], { type: 'text/plain' }),
            'text/html': new Blob([text], { type: 'text/html' }),
          })]);
          if (attempt === current.current) setResult({ ok: true, label });
          return;
        } catch {
          // WebKit can withhold the rich pasteboard. The native bridge can still copy text.
          if (attempt !== current.current) return;
        }
      }
      await platform().writeClipboard(text);
      if (format === 'html') label = 'Copied HTML source';
      if (attempt === current.current) setResult({ ok: true, label });
    } catch {
      if (attempt === current.current) setResult({ ok: false, label: 'Couldn’t copy' });
    }
  }
  const reset = useCallback(() => {
    ++current.current;
    setResult(undefined);
  }, []);
  return { copy, result, reset };
}

export function CopyIcon({ result }: { result?: Result }) {
  return <HugeiconsIcon aria-hidden icon={result ? result.ok ? Tick02Icon : AlertCircleIcon : Copy01Icon}
    strokeWidth={1.75} className={cn(result && (result.ok ? 'text-success' : 'text-destructive'))} />;
}
