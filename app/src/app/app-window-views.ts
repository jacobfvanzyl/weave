import { useEffect, useMemo, useRef, useState } from 'react';
import { type AppModel, type OpenSession, sessionKey } from './app-controller';
import type { SessionBlock } from '@/host/protocol';
import { APP_BLOCK, screenSource } from '@/session/blocks';
import { layoutBlocks } from '@/session/layout';

export type AppView = { kind: 'keeping' } | { kind: 'viewing' } | { kind: 'failed'; message: string };
export type AppWindowViews = {
  get(session: OpenSession, block: SessionBlock): AppView | undefined;
  set(session: OpenSession, block: SessionBlock, view?: AppView, previous?: AppView): void;
};

/** Per app window, in memory. Switching Sessions stops the stream, but can
 * resume viewing exactly the same assignment here. Control never survives. */
export function useAppWindowViews(model: AppModel, active = model.session): AppWindowViews {
  const dispatcher = model.dispatcher?.id;
  const [views, setViews] = useState<ReadonlyMap<string, AppView>>(new Map());
  const key = (session: string, block: SessionBlock) => JSON.stringify([dispatcher, screenSource(session, block)]);
  const present = useMemo(() => {
    if (!views.size) return;
    const layouts = new Map((model.known ?? []).map((entry) => [sessionKey(entry.hostId, entry.directory), entry.layout]));
    if (active) layouts.set(active.key, active.layout);
    const sources = new Set<string>();
    for (const [id, layout] of layouts) {
      if (!layout) continue;
      for (const block of layoutBlocks(layout)) if (block.type === APP_BLOCK) sources.add(key(id, block));
    }
    return sources;
  }, [model.known, active?.key, active?.layout, dispatcher, views.size]);
  // Choosing a window can reach React before its optimistic layout does.
  // Only revoke consent for a source that actually disappeared from the layout.
  const last = useRef({ dispatcher, present });
  useEffect(() => {
    const before = last.current;
    last.current = { dispatcher, present };
    if (before.dispatcher !== dispatcher) {
      setViews(new Map());
      return;
    }
    const previous = before.present;
    if (!previous || !present || previous === present) return;
    setViews((current) => {
      const next = new Map(current);
      for (const id of current.keys()) if (previous.has(id) && !present.has(id)) next.delete(id);
      return next.size === current.size ? current : next;
    });
  }, [dispatcher, present]);
  return {
    get: (session, block) => views.get(key(session.key, block)),
    set: (session, block, view, previous) => {
      const id = key(session.key, block);
      setViews((current) => {
        if (previous && current.get(id) !== previous) return current;
        const next = new Map(current);
        if (view) next.set(id, view);
        else next.delete(id);
        return next;
      });
    },
  };
}
