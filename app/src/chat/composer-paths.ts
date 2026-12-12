import { useEffect, useEffectEvent, useState } from 'react';
import type { AppActions, DirectoryListing } from '@/app/app-controller';

export type ComposerFiles = {
  hostId: string;
  cwd: string;
  listDirectory: AppActions['listDirectory'];
};
export type PathOption = { kind: 'directory' | 'file'; name: string };
export type PathToken = { start: number; end: number; directory: string; query: string };

// Keep the TUI's @path and @"a path with spaces" spelling. An @ starts a
// reference only at a word boundary. Don't complete over a selection or
// request an absolute directory or a parent outside the thread's directory.
const unsafe = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u;
export function pathToken(text: string, caret: number): PathToken | undefined {
  const match = /(?:^|\s)@(?:"((?:[^"\\\r\n]|\\["\\])*)|([^\s"]*))$/u.exec(text.slice(0, caret));
  if (!match) return;
  const quoted = match[1] !== undefined;
  const raw = match[1] ?? match[2];
  const end = quoted && text[caret] === '"' ? caret + 1 : caret;
  if (text[end] && !/[\s.,;:!?)]/.test(text[end])) return;
  const path = quoted ? raw.replace(/\\(["\\])/g, '$1') : raw;
  if (unsafe.test(path) || path.startsWith('~') || path.startsWith('/')) return;
  const split = path.lastIndexOf('/') + 1;
  const directory = path.slice(0, split);
  if (directory.includes('//') || directory.split('/').some((part) => part === '.' || part === '..')) return;
  return { start: caret - raw.length - (quoted ? 2 : 1), end, directory, query: path.slice(split) };
}

/** Directories leave the caret inside the reference for the next choice.
 * A file finishes it, preserving any text that follows the caret. */
export function insertPath(text: string, token: PathToken, option: PathOption) {
  const directory = option.kind === 'directory';
  const path = token.directory + option.name + (directory ? '/' : '');
  const quoted = /[\s"\\]|[.,;:!?)']$/.test(path);
  const inserted = text.slice(0, token.start) + '@' + (quoted ? JSON.stringify(path) : path);
  const after = text.slice(token.end) || (directory ? '' : ' ');
  const caret = inserted.length + (directory ? -Number(quoted) : Number(after.startsWith(' ')));
  return { text: inserted + after, caret };
}

const limit = 40;
function pathMatches(listing: DirectoryListing, query: string) {
  const search = query.toLowerCase();
  const prefix: PathOption[] = [];
  const other: PathOption[] = [];
  function match(name: string, kind: PathOption['kind']) {
    if (!name || name === '.' || name === '..' || name.includes('/') || unsafe.test(name)) return;
    const lower = name.toLowerCase();
    if (lower.startsWith(search)) prefix.push({ kind, name });
    else if (lower.includes(search)) other.push({ kind, name });
  }
  for (const directory of listing.directories) match(directory, 'directory');
  for (const file of listing.files ?? []) match(file, 'file');
  const matches = [...prefix, ...other];
  return {
    options: matches.slice(0, limit),
    note: listing.truncated ? 'Partial list from Host' : matches.length > limit ? 'Type to narrow' : undefined,
  };
}

type Answer = { key: string; listing: DirectoryListing } | { key: string; error: string };
type PathOptions = { options: PathOption[]; note?: string; loading?: boolean };

/** One files/list per visited directory. Filter locally while typing. The
 * controller may be replaced as a turn streams, without invalidating the list. */
export function usePathOptions(files?: ComposerFiles, token?: PathToken): PathOptions | undefined {
  const hostId = files?.hostId;
  const root = files?.cwd.replace(/\/+$/, '');
  const path = files && token ? (token.directory ? `${root}/${token.directory.slice(0, -1)}` : files.cwd) : undefined;
  const hidden = token?.query.startsWith('.') ?? false;
  const key = path && JSON.stringify([hostId, path, hidden]);
  const list = useEffectEvent((request: Parameters<AppActions['listDirectory']>[0]) => files?.listDirectory(request));
  const [answer, setAnswer] = useState<Answer>();

  useEffect(() => {
    setAnswer(undefined);
    if (!key || !hostId || !path) return;
    let cancelled = false;
    const timer = setTimeout(async () => {
      try {
        const listing = await list({ hostId, path, ...(hidden ? { hidden: true } : {}) });
        if (listing && !cancelled) setAnswer({ key, listing });
      } catch (error) {
        if (!cancelled) setAnswer({ key, error: error instanceof Error ? error.message : "Couldn't list this directory." });
      }
    }, 100);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [key, hostId, path, hidden]);

  if (!token || !key) return;
  if (answer?.key !== key) return { options: [], loading: true, note: 'Looking up paths…' };
  if ('error' in answer) return { options: [], note: answer.error };
  return pathMatches(answer.listing, token.query);
}
