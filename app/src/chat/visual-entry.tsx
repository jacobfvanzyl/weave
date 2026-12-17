import { useEffect, useState } from 'react';
import type { ThreadActions } from '@/app/app-controller';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { visualCaption, type TimelineVisual } from './timeline';
import { VisualFrame } from './visual-frame';
import { VisualDialog } from './visual-dialog';

type Page = { key: string; html?: string; offline?: boolean; failed?: boolean };

/** Unavailable, old and offline clients can still read any revision's conclusion. */
export function VisualEntry({ entry, read, attached, finding }: {
  entry: TimelineVisual;
  read?: ThreadActions['readVisual'];
  attached: boolean;
  finding: boolean;
}) {
  const [selected, select] = useState<number>();
  const latest = entry.revisions.at(-1)!;
  const visual = finding ? latest : entry.revisions.find(page => page.revision === selected) ?? latest;
  const caption = visualCaption(entry, visual);
  const key = JSON.stringify([visual.handle, visual.revision, visual.sha256]);
  const [loaded, setLoaded] = useState<Page>();
  const [warning, setWarning] = useState<string>();
  const [retry, setRetry] = useState(0);
  const page = read && loaded?.key === key ? loaded : undefined;
  useEffect(() => {
    if (!read) return;
    let current = true;
    void read(visual).then(
      result => { if (current) setLoaded({ key, ...result }); },
      () => { if (current) setLoaded({ key, failed: true }); },
    );
    return () => { current = false; };
  }, [key, read, visual, attached, retry]);
  return (
    <figure aria-label={visual.title} data-transcript-entry={entry.id} data-slot="visual"
      className="min-w-0 overflow-hidden rounded-xl border border-border/70">
      <figcaption className="flex min-h-10 min-w-0 items-center gap-2 py-1.5 ps-3 pe-2">
        <span data-visual-text className="min-w-0 flex-1 truncate text-sm font-medium" title={visual.title}>{visual.title}</span>
        {entry.revisions.length > 1 && (
          <select aria-label={'Revision of ' + visual.title} value={visual.revision} disabled={finding}
            className="h-7 cursor-pointer rounded-md bg-transparent px-1 text-xs text-muted-foreground hover:bg-muted pointer-coarse:h-10"
            onChange={event => {
              const revision = Number(event.currentTarget.value);
              select(revision === latest.revision ? undefined : revision);
            }}>
            {[...entry.revisions].reverse().map(page => (
              <option key={page.revision} value={page.revision}>
                {page.revision === latest.revision ? 'Latest · v' : 'v'}{page.revision}
              </option>
            ))}
          </select>
        )}
        {page?.html && <VisualDialog key={key} visual={visual} html={page.html} />}
      </figcaption>
      {page?.html && <div className="px-3 pb-2">
        <VisualFrame key={key} visual={visual} html={page.html} onWarning={() => setWarning(key)}
          onError={() => setLoaded({ key, failed: true })} />
      </div>}
      {caption && <p data-visual-text className="px-3 pb-3 text-sm/relaxed whitespace-pre-wrap wrap-anywhere" dir="auto">
        {caption}
      </p>}
      {read && (!page || page.failed || page.offline || warning === key) && (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-xs text-muted-foreground" role="status">
          {!page && <Spinner aria-label="Loading Visual" className="size-4" />}
          {page?.offline && <span>Offline copy</span>}
          {page?.failed ? (
            <>
              <span>Visual unavailable</span>
              {attached && <Button size="sm" variant="ghost" onClick={() => {
                setLoaded(undefined);
                setWarning(undefined);
                setRetry(n => n + 1);
              }}>Retry Visual</Button>}
            </>
          ) : warning === key && <span>Some interactions are unavailable.</span>}
        </div>
      )}
    </figure>
  );
}
