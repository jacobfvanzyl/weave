import type { AppModel, ThreadSummary } from '@/app/app-controller';
import { requestKey } from '@/session/inbox';

/** A notification the Mac shows for a thread. */
export type Notice = { key: string; title: string; body: string; item?: string; due?: number; expires?: number };

const generic = { title: 'Weave', body: 'A request is waiting.' };

/** Older and standalone Hosts can still signal a transition to waiting. */
export function noticesFor(before: readonly ThreadSummary[], after: readonly ThreadSummary[]): Notice[] {
  const previous = new Map(before.map((thread) => [thread.key, thread]));
  const notices: Notice[] = [];
  for (const thread of after) {
    const was = previous.get(thread.key);
    if (!was || was.activity === thread.activity) continue;
    if (thread.activity === 'waiting') {
      notices.push({ key: thread.key, ...generic });
    }
  }
  return notices;
}

export type NoticeSource = Pick<AppModel, 'hosts' | 'inbox'> & { threads: readonly ThreadSummary[] };

const entries = (source: NoticeSource) => [...(source.inbox?.items ?? []), ...(source.inbox?.notices ?? [])];

/** A first snapshot never replays old alerts. Keep a future alert on the
 * schedule only while its latest shared state still allows it. */
export function macNotices(before: NoticeSource | undefined, after: NoticeSource, queued = new Set<string>()): Notice[] {
  const local = before ? noticesFor(before.threads, after.threads) : [];
  const rules = !!after.inbox?.preferences;
  if (!after.inbox?.current && !rules) return local;
  const shared = new Set(after.hosts.filter((host) => host.reportsRequests).map((host) => host.id));
  const waiting = new Set(after.threads.filter((thread) => shared.has(thread.hostId) && thread.activity === 'waiting')
    .map((thread) => thread.key));
  const notices = local.filter((notice) => !waiting.has(notice.key));
  if (!after.inbox?.current) return notices;
  const known = new Set(before ? entries(before).map((item) => item.id) : []);
  for (const item of entries(after)) {
    const request = 'request' in item ? item.request : undefined;
    if (item.seenAt != null || item.resolvedAt != null || ('live' in item && !item.live)) continue;
    if (rules && item.alertAt == null) continue;
    // A restart can still be within the grace period. Restore only future timers.
    const restoring = !before?.inbox?.current && rules && item.alertAt != null && item.alertAt > Date.now();
    if (!restoring && !queued.has(item.id) && (!before?.inbox?.current || known.has(item.id))) continue;
    const created = 'request' in item ? item.request.createdAt : item.createdAt;
    notices.push({
      ...generic, item: item.id, key: 'request' in item ? requestKey(item) : item.id,
      ...(rules && { due: item.alertAt!, expires: Math.min(created + 3_600_000, request?.expiresAt ?? Infinity) }),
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
