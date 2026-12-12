import { useEffect, useRef, useState } from 'react';
import type { AppActions, WorktreeBases } from '@/app/app-controller';

/** Searches the Host’s local refs only. An empty query reuses the known first page.
 * A late result or a retry never replaces a more recent query. */
export function useBranchSearch(list: AppActions['listWorktreeBases'], hostId: string, repo: string, initial: WorktreeBases | undefined, query: string) {
  const [page, setPage] = useState(initial);
  const [loading, setLoading] = useState(Boolean(list && (query || !initial)));
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const read = async (id: number, cursor?: number) => {
    if (!list) return;
    setLoading(true);
    setError(undefined);
    try {
      const result = await list({ hostId, repo, query, cursor });
      if (request.current !== id) return;
      setPage((previous) => cursor === undefined ? result : { ...result, branches: [...(previous?.branches ?? []), ...result.branches] });
    } catch (cause) {
      if (request.current === id) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (request.current === id) setLoading(false);
    }
  };
  useEffect(() => {
    const id = ++request.current;
    setPage(query ? undefined : initial);
    setError(undefined);
    // The Local picker opens directly, without the New worktree form's preloaded page.
    setLoading(Boolean(list && (query || !initial)));
    const timer = query && list ? setTimeout(() => void read(id), 180) : undefined;
    if (list && !query && !initial) void read(id);
    return () => { request.current++; clearTimeout(timer); };
  }, [query, initial, hostId, repo, revision, !!list]);
  return { page, loading, error, more: () => void read(++request.current, page?.nextCursor), retry: () => setRevision((n) => n + 1) };
}
