import { sessionKey, threadKey, type AppModel } from '@/app/app-controller';
import { allSubagents, pendingRequests, type AcpTranscript, type TranscriptEntry } from '@/chat/acp-transcript';
import type { InboxItem, InboxNotice, NotificationKind } from '@/host/protocol';
import { blockOfThread } from './blocks';
import { botSelection } from './bots';
import { botSessionKey, botSessionKeys, threadSessions } from './sessions';
import { waitingWork, type Destination } from './work-index';

export const requestKey = (item: InboxItem) => threadKey(item.hostId, item.request.threadId);

export const pendingId = (entry: TranscriptEntry) => entry.kind === 'tool' ? entry.permission?.requestId
  : entry.kind === 'elicitation' ? entry.requestId : undefined;

export function findRequest(root: AcpTranscript, id: string) {
  for (const transcript of [root, ...allSubagents(root).map((child) => child.transcript)]) {
    const entry = pendingRequests(transcript).find((entry) => pendingId(entry) === id);
    if (entry) return { transcript, entry };
  }
}

/** Use an existing Block only. A Bot's history, a successor and a directory shared
 * with a Session are all insufficient evidence that a question belongs there. */
export function requestPlace(model: AppModel, item: InboxItem) {
  const key = requestKey(item);
  const bot = model.bots?.find((bot) => bot.hostId === item.hostId && bot.thread === item.request.threadId);
  if (bot && botSessionKey(bot, model.threads)) return { selection: botSelection(bot.id), block: undefined };
  const selection = threadSessions(model).get(key);
  // The saved layout of a Bot's home can still show its previous thread.
  if (!selection || botSessionKeys(model).has(selection)) return;
  const layout = model.session?.key === selection ? model.session.layout
    : model.known?.find((session) => sessionKey(session.hostId, session.directory) === selection)?.layout;
  const block = layout && blockOfThread(layout, item.request.threadId);
  if (block) return { selection, block: block.id };
}

export const noticeLabels: Record<NotificationKind, string> = {
  permission: 'Permission', question: 'Question', review: 'Review requested', outage: 'Host offline',
  failure: 'Turn failed', authentication: 'Sign-in expired', connector: 'Connection problem',
};

export type InboxRow = {
  kind: 'Request'; item: InboxItem | InboxNotice; key: string; id: string; title: string; detail: string;
  at: number; offline: boolean; label: string;
};
export type WaitingRow = Destination | InboxRow;

export function requestOffline(model: AppModel, item: InboxItem) {
  return !model.inbox?.current || !item.live || model.dispatcher?.status !== 'connected'
    || model.hosts.find((host) => host.id === item.hostId)?.status !== 'connected';
}

/** The old thread-level source still works on older Hosts and on a disconnected
 * Mac. Never show both sources for the same question. */
export function waitingRows(model: AppModel, work: Destination[]): WaitingRow[] {
  const legacy = waitingWork(work);
  const inbox = model.inbox;
  if (!inbox) return legacy;
  const names = new Map(model.hosts.map((host) => [host.id, host]));
  const threads = new Map(model.threads.map((thread) => [thread.key, thread]));
  const destinations = new Map<string, Destination>();
  for (const destination of work) {
    if (destination.kind === 'Thread' && !destination.native) destinations.set(destination.key, destination);
    if (destination.kind === 'Bot' && destination.bot.thread)
      destinations.set(threadKey(destination.bot.hostId, destination.bot.thread), destination);
  }
  const local = new Set<string>();
  const fallback = legacy.filter((entry) => {
    if (entry.kind === 'Thread' && entry.native) return true;
    const hostId = entry.kind === 'Bot' ? entry.bot.hostId : threads.get(entry.key)?.hostId;
    const host = hostId && names.get(hostId);
    if (host && host.reportsRequests && (inbox.current || inbox.preferences)) return false;
    if (entry.kind === 'Bot' && entry.bot.thread) local.add(threadKey(entry.bot.hostId, entry.bot.thread));
    if (entry.kind === 'Thread') local.add(entry.key);
    return true;
  });
  const items = inbox.items.filter((item) => !local.has(requestKey(item))).sort((a, b) => a.request.createdAt - b.request.createdAt);
  const counts = new Map<string, number>();
  const groups = new Map<string, number>();
  for (const item of items) {
    const group = JSON.stringify([requestKey(item), item.request.kind]);
    groups.set(group, (groups.get(group) ?? 0) + 1);
  }
  const rows = items.map((item): InboxRow => {
    const key = requestKey(item);
    const host = names.get(item.hostId);
    const dest = destinations.get(key);
    const thread = threads.get(key);
    const group = JSON.stringify([key, item.request.kind]);
    const index = (counts.get(group) ?? 0) + 1;
    counts.set(group, index);
    const label = item.request.kind === 'permission' ? 'Permission' : 'Question';
    return {
      kind: 'Request', key, item, id: item.id, at: item.request.createdAt,
      title: dest?.title || thread?.title || thread?.agentName || host?.name || 'Request',
      detail: dest?.detail || host?.name || 'Host offline',
      offline: requestOffline(model, item),
      label: (groups.get(group) ?? 0) > 1 ? label + ' ' + index : label,
    };
  });
  const notices = (inbox.notices ?? []).map((item): InboxRow => {
    const key = item.hostId && item.threadId ? threadKey(item.hostId, item.threadId) : item.id;
    const label = noticeLabels[item.kind];
    const name = item.hostId && names.get(item.hostId)?.name;
    return {
      kind: 'Request', key, item, id: item.id, at: item.createdAt, label,
      title: destinations.get(key)?.title || threads.get(key)?.title || item.subject || name || label,
      detail: item.threadId && name ? name : 'Weave', offline: !inbox.current,
    };
  });
  return [...rows, ...notices, ...fallback].sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}
