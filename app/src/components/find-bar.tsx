import { Spinner } from '@/components/ui/spinner';
import { useId, type ReactNode, type RefObject } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowUp01Icon, Cancel01Icon, Search01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FIND_LIMIT } from '@/lib/find';

/** The same keyboard and touch controls find a passage in a thread or a line in a terminal. */
export function FindBar({
  label, placeholder, description, className, input, query, onQueryChange, count, position, step, close, children, pending, announcement,
}: {
  label: string;
  placeholder: string;
  description: string;
  className?: string;
  input: RefObject<HTMLInputElement | null>;
  query: string;
  onQueryChange(next: string): void;
  count: number;
  position: number;
  pending?: boolean;
  announcement?: string;
  step(direction: 1 | -1): void;
  close(): void;
  children?: ReactNode;
}) {
  const hint = useId();
  const navigate = (direction: 1 | -1) => {
    step(direction);
    input.current?.focus({ preventScroll: true });
  };
  return (
    <div
      role="search"
      aria-label={label}
      className={className}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
          event.stopPropagation();
          event.preventDefault();
          close();
        }
      }}
    >
      <div className="rounded-xl border bg-composer-background p-1 shadow-sm focus-within:border-ring/60">
        <div className="flex min-w-0 items-center gap-0.5">
          <HugeiconsIcon icon={Search01Icon} strokeWidth={2} className="ml-1.5 size-3.5 shrink-0 text-muted-foreground" />
          <Input
            ref={input}
            autoFocus
            aria-label={label}
            aria-describedby={hint}
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={FIND_LIMIT}
            placeholder={placeholder}
            className="flex-1 border-0 bg-transparent px-1.5 shadow-none focus-visible:ring-0 dark:bg-transparent"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
              event.preventDefault();
              step(event.shiftKey ? -1 : 1);
            }}
          />
          <span id={hint} className="sr-only">{description} Return for next, Shift Return for previous, Escape to close.</span>
          {announcement !== undefined && <span role="status" className="sr-only">{announcement}</span>}
          <span role={announcement === undefined ? 'status' : undefined} className="shrink-0 px-1 text-xs text-muted-foreground tabular-nums">
            {query.trim() && (pending ? <><Spinner aria-hidden className="mr-1 size-4" />Finding…</> : count ? position < 0 ? `${count} found` : `${position + 1} of ${count}` : 'No matches')}
          </span>
          <Button type="button" size="icon" variant="ghost" aria-label="Previous match" title="Previous match (Shift Return)" className="pointer-coarse:size-9" disabled={!count} onClick={() => navigate(-1)}>
            <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={2} />
          </Button>
          <Button type="button" size="icon" variant="ghost" aria-label="Next match" title="Next match (Return)" className="pointer-coarse:size-9" disabled={!count} onClick={() => navigate(1)}>
            <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} />
          </Button>
          <Button type="button" size="icon" variant="ghost" aria-label="Close find" title="Close find (Escape)" className="pointer-coarse:size-9" onClick={close}>
            <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
          </Button>
        </div>
        {children}
      </div>
    </div>
  );
}
