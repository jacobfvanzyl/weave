import { useEffect, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { AlertCircleIcon, Copy01Icon, Edit02Icon, QuoteUpIcon, Tick02Icon } from '@hugeicons/core-free-icons';
import { platform } from '@/app/platform';
import { Button } from '@/components/ui/button';
import { MessageFooter } from '@/components/ui/message';
import { cn } from '@/lib/utils';
import type { EntryTimes, TranscriptMessage } from './acp-transcript';
import { messageText, quoteMessage } from './message-text';

const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const dateAndTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

/** Keep the row's height stable when the pointer enters it or the copy result changes. */
export function MessageActions({ message, insertText }: {
  message: TranscriptMessage & EntryTimes;
  /** Absent in a read-only transcript. */
  insertText?: (text: string) => void;
}) {
  const [copied, setCopied] = useState<'copied' | 'failed'>();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(undefined), 2_000);
    return () => clearTimeout(timer);
  }, [copied]);

  const user = message.role === 'user';
  const at = message.startedAt ?? message.updatedAt;
  const text = messageText(message);
  if (!text.trim()) return null;
  const copy = async () => {
    try {
      await platform().writeClipboard(text);
      setCopied('copied');
    } catch {
      setCopied('failed');
    }
  };
  const reuse = user ? 'Reuse prompt' : 'Quote in reply';
  const result = copied === 'failed' ? 'Couldn’t copy' : copied ? 'Copied' : undefined;
  return (
    <MessageFooter
      className={cn(
        '-mt-1 gap-0.5 px-0 text-muted-foreground transition-opacity motion-reduce:transition-none',
        user ? '-mr-1 flex-row-reverse' : '-ml-1',
        !copied && '[@media(hover:hover)]:opacity-0 group-hover/message:opacity-100 group-focus-within/message:opacity-100',
      )}
    >
      <Button
        type="button"
        size="icon"
        variant="ghost"
        className={cn('pointer-coarse:size-9', copied === 'failed' && 'text-destructive', copied === 'copied' && 'text-success')}
        aria-label="Copy message"
        title="Copy message as Markdown"
        onClick={() => void copy()}
      >
        <HugeiconsIcon icon={copied === 'failed' ? AlertCircleIcon : copied ? Tick02Icon : Copy01Icon} strokeWidth={1.75} />
      </Button>
      {insertText && (
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="pointer-coarse:size-9"
          aria-label={reuse}
          title={reuse}
          onClick={() => insertText(user ? text : quoteMessage(text))}
        >
          <HugeiconsIcon icon={user ? Edit02Icon : QuoteUpIcon} strokeWidth={1.75} />
        </Button>
      )}
      <span aria-live="polite" className={cn('mx-1 text-xs empty:hidden', copied === 'failed' && 'text-destructive')}>{result}</span>
      {!result && at !== undefined && Number.isFinite(new Date(at).valueOf()) && (
        <time className="mx-1 tabular-nums" dateTime={new Date(at).toISOString()} title={dateAndTime.format(at)}>{clock.format(at)}</time>
      )}
    </MessageFooter>
  );
}
