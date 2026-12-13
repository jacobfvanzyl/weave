import type { AppModel, ThreadSummary } from '@/app/app-controller';
import { requestKey } from '@/session/inbox';

/** A notification the Mac shows for a thread. */
export type Notice = { key: string; title: string; body: string; item?: string };

const named = (thread: ThreadSummary) => thread.title || `${thread.agentName} in ${thread.cwd.split('/').filter(Boolean).at(-1) ?? thread.cwd}`;

/**
 * What changed in the threads that the person should hear while the app isn't in front: a thread
 * that started waiting on them, as for a permission or a question, and a turn that ended. A thread
 * seen for the first time says nothing, so neither does the app's first listing, nor a Host that
 * connects again.
 */
export function noticesFor(before: readonly ThreadSummary[], after: readonly ThreadSummary[]): Notice[] {
  const previous = new Map(before.map((thread) => [thread.key, thread]));
  const notices: Notice[] = [];
  for (const thread of after) {
    const was = previous.get(thread.key);
    if (!was || was.activity === thread.activity) continue;
    if (thread.activity === 'waiting') {
      notices.push({ key: thread.key, title: named(thread), body: thread.waitingOn ? `Waiting on you: ${thread.waitingOn}` : 'Waiting on you.' });
    } else if (was.activity === 'running' && thread.activity === 'idle') {
      notices.push({ key: thread.key, title: named(thread), body: `${thread.agentName} finished its turn.` });
    }
  }
  return notices;
}

export type NoticeSource = Pick<AppModel, 'hosts' | 'inbox'> & { threads: readonly ThreadSummary[] };

/** One source per Host. An initial snapshot (including after reconnect) is a baseline,
 * not a backlog of alerts. The local path still handles older Hosts and finished turns. */
export function macNotices(before: NoticeSource | undefined, after: NoticeSource): Notice[] {
  if (!before) return [];
  const local = noticesFor(before.threads, after.threads);
  if (!after.inbox?.current) return local;
  const shared = new Set(after.hosts.filter((host) => host.reportsRequests).map((host) => host.id));
  const waiting = new Set(after.threads.filter((thread) => shared.has(thread.hostId) && thread.activity === 'waiting')
    .map((thread) => thread.key));
  const notices = local.filter((notice) => !waiting.has(notice.key));
  if (!before.inbox?.current) return notices;
  const known = new Set(before.inbox.items.map((item) => item.id));
  for (const item of after.inbox.items) {
    if (known.has(item.id) || !item.live || item.seenAt != null) continue;
    notices.push({
      key: requestKey(item), item: item.id, title: 'Weave',
      body: item.request.kind === 'permission' ? 'A permission request is waiting.' : 'A question is waiting.',
    });
  }
  return notices;
}

/** `weave://thread/<host>/<thread>`: a link that opens a thread, as its key. */
export function threadLink(link: string): string | undefined {
  try {
    const parsed = new URL(link);
    if (parsed.protocol !== 'weave:' || parsed.host !== 'thread') return undefined;
    const [hostId, threadId, ...rest] = parsed.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    return hostId && threadId && rest.length === 0 ? `${hostId}/${threadId}` : undefined;
  } catch {
    return undefined;
  }
}
