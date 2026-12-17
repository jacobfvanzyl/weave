import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ThreadActions } from '@/app/app-controller';
import type { TranscriptEntry } from '@/chat/acp-transcript';
import { reportedEdits } from '@/chat/changes';
import type { ReviewCitation } from '@/chat/citation';
import { EditView } from '@/chat/edit-view';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import type { Diff } from '@/chat/transcript-types';
import { Annotations, rangeLabel, reportedRevision, type Annotation } from './annotation';
import { OpenFile } from './file-target';

type Source = { citation: ReviewCitation; diff?: Diff; loading?: boolean };

type Sources = {
  entries: readonly TranscriptEntry[];
  repo?: string;
  read?: ThreadActions['reviewChanges'];
  preview?: ThreadActions['previewFile'];
};

async function resolveChange(location: Annotation, sources: Sources): Promise<Diff | undefined> {
  if (location.kind === 'reported') {
    const edit = reportedEdits(sources.entries).find((item) => item.id === location.editId);
    if (location.repo && sources.repo && location.repo !== sources.repo) return;
    if (edit?.diff.path === location.path && await reportedRevision(edit.diff) === location.revision) return edit.diff;
  }
  if (location.kind === 'git' && sources.read && sources.repo === location.repo) {
    const result = await sources.read(location.source, location.path);
    const pair = result.comparison;
    if (result.repo !== location.repo || result.worktree !== location.worktree || pair?.state !== 'ready'
      || pair.path !== location.path || pair.revision !== location.revision) return;
    return { path: pair.path, oldText: pair.before, newText: pair.after ?? '' };
  }
}

/** No review polling. Resolve a saved selection only for an explicit jump or send. */
export function ThreadAnnotations({ children, add, enabled, scope, ...sources }: Sources & {
  children: ReactNode; enabled: boolean; scope?: string; add(citation: ReviewCitation): void;
}) {
  const [saved, setSource] = useState<Source & { scope?: string }>();
  const source = saved?.scope === scope ? saved : undefined;
  const open = useContext(OpenFile);
  const sequence = useRef(0);
  useEffect(() => {
    sequence.current++;
    setSource(undefined);
  }, [scope]);
  const jump = async (citation: ReviewCitation) => {
    const item = citation.review;
    const request = ++sequence.current;
    if (item.kind === 'file' && open) {
      const destination = item.path + '#L' + item.from + '-L' + item.to;
      open({ destination, name: item.path.split('/').at(-1) || item.path, path: item.path,
        location: ':' + item.from + '–' + item.to }, undefined, item.revision);
      return;
    }
    setSource({ scope, citation, loading: true });
    const diff = await resolveChange(item, sources).catch(() => undefined);
    if (request === sequence.current) setSource({ scope, citation, diff });
  };
  const current = async (items: ReviewCitation[]) => {
    const checked = new Set<string>();
    for (const { review } of items) {
      const id = JSON.stringify([review.kind, review.path, review.revision, review.kind === 'reported' ? review.editId : null]);
      if (checked.has(id)) continue;
      if (review.kind === 'file') {
        const meta = await sources.preview?.(review.path);
        if (meta?.path !== review.canonical || meta.revision !== review.revision) return false;
      } else if (!await resolveChange(review, sources)) return false;
      checked.add(id);
    }
    return true;
  };
  return (
    <Annotations.Provider value={enabled ? { add, jump, current } : undefined}>
      {children}
      {source && <Dialog open onOpenChange={(visible) => {
        if (!visible) { sequence.current++; setSource(undefined); }
      }}>
        <DialogContent className="flex max-h-[85dvh] w-[min(52rem,calc(100%-1rem))] flex-col gap-3 overflow-auto p-4 sm:max-w-none">
          <DialogTitle className="pr-8 text-base">Quoted change</DialogTitle>
          <DialogDescription className="font-mono text-xs wrap-anywhere">{rangeLabel(source.citation.review)} · {source.citation.review.revision.slice(0, 12)}</DialogDescription>
          {source.loading ? <p role="status">Checking source…</p>
            : source.diff && (source.citation.review.kind === 'reported' || sources.read)
              ? <EditView diff={source.diff} quoted={source.citation.review} />
              : <>
                <p role="alert" className="text-sm">The source changed or is unavailable. This is the saved quote.</p>
                <pre className="overflow-auto rounded-md bg-muted p-3 font-mono text-xs select-text">{source.citation.text}</pre>
              </>}
        </DialogContent>
      </Dialog>}
    </Annotations.Provider>
  );
}
