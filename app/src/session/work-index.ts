import { threadKey, type AppModel, type BotSummary, type SessionSummary } from '@/app/app-controller';
import { botRowState, botRowSubscript, botSelection, type BotRowState } from './bots';
import { containing, sessionLabel, threadTabs } from './sessions';

/** A destination always goes through the same selection path as a sidebar or notification click. */
export type Destination = {
  id: string;
  title: string;
  detail: string;
  keywords: string;
  at?: number;
  state?: BotRowState;
  /** A particular request, including one in another Block of the Session on screen. */
  request?: string;
} & (
  | { kind: 'Session'; key: string }
  | { kind: 'Bot'; key: string; bot: BotSummary }
  | { kind: 'Thread'; key: string; session: string }
  | { kind: 'Project'; key: string }
  | { kind: 'Host'; key: string }
);

const join = (...parts: (string | undefined)[]) => [...new Set(parts.filter(Boolean))].join(' · ');

export function indexWork(model: AppModel, sessions: readonly SessionSummary[]): Destination[] {
  const result: Destination[] = [];
  const threads = new Map(model.threads.map((thread) => [thread.key, thread]));
  const hosts = new Map(model.hosts.map((host) => [host.id, host]));
  const tabs = new Map<string, string>();
  for (const tab of threadTabs(sessions, model)) {
    for (const block of tab.blocks) tabs.set(block.thread, tab.name);
  }

  for (const bot of model.bots ?? []) {
    const state = botRowState(bot, model.unread);
    const current = bot.thread && threads.get(threadKey(bot.hostId, bot.thread));
    const key = botSelection(bot.id);
    result.push({
      kind: 'Bot', id: key, key, bot, title: bot.name, state,
      detail: join(bot.hostName, state === 'needsYou' ? (bot.paused ? 'Schedules paused' : undefined)
        : state === 'working' && !bot.startingThread ? bot.agentId : botRowSubscript(bot, state)),
      request: state === 'needsYou' ? (current && current.waitingOn) || 'Needs your input' : undefined,
      keywords: join(bot.home, bot.agentId, bot.lastMessage, current && current.title),
      at: bot.waitingSince ?? bot.lastMessageAt ?? bot.threads.at(-1)?.startedAt,
    });
  }
  for (const session of sessions) {
    const host = hosts.get(session.hostId);
    const project = containing(model.projects ?? [], session.hostId, session.directory, session.git?.repo);
    const label = sessionLabel(session);
    const context = join(project?.name, session.name, session.git ? label : undefined, host?.name);
    const location = join(host?.name, project?.name, session.directory, label);
    const away = host && host.status !== 'connected';
    result.push({
      kind: 'Session', key: session.key, id: `session:${session.key}`, title: session.name,
      detail: join(label, host?.name), keywords: location, at: session.lastActivityAt,
      state: away ? 'away' : session.waiting ? 'needsYou' : session.running ? 'working' : session.unread ? 'unread' : 'idle',
    });
    for (const key of session.threads) {
      const thread = threads.get(key);
      if (!thread || thread.state === 'closed') continue;
      const waiting = thread.activity === 'waiting';
      const state = away ? 'away' : waiting ? 'needsYou' : thread.activity === 'running' ? 'working' : model.unread.has(key) ? 'unread' : 'idle';
      const tab = tabs.get(key);
      result.push({
        kind: 'Thread', key, id: `thread:${key}`, session: session.key,
        title: thread.title || tab || `${thread.agentName} in ${session.name}`,
        detail: join(context, tab !== thread.title ? tab : undefined, thread.agentName),
        keywords: join(location, thread.cwd, tab, thread.lastMessage, thread.waitingOn),
        at: thread.lastActivityAt, state,
        request: state === 'needsYou' ? thread.waitingOn || 'Needs your input' : undefined,
      });
    }
  }
  for (const project of model.projects ?? []) {
    if (!project.locations.some(({ hostId }) => hosts.get(hostId)?.status === 'connected')) continue;
    result.push({
      kind: 'Project', id: `project:${project.id}`, key: project.id, title: project.name,
      detail: 'Start a Session', keywords: project.locations.map(({ hostId, path }) => join(hosts.get(hostId)?.name, path)).join(' '),
    });
  }
  for (const host of model.hosts) {
    result.push({
      kind: 'Host', id: `host:${host.id}`, key: host.id, title: host.name,
      detail: join('Connections', host.status), keywords: host.id,
    });
  }
  return result;
}

/** Child threads and Bots reflect the actual request. Their containing Session is never a duplicate. */
export const waitingWork = (work: readonly Destination[]) =>
  work.filter(({ request }) => request).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));

export function nextWaiting(waiting: readonly Destination[], selected?: string, front?: string) {
  if (!waiting.length) return;
  const current = waiting.findIndex((item) => item.kind === 'Thread' ? item.key === front : item.key === selected);
  return waiting[(current + 1) % waiting.length];
}

/** One recent destination per Session or Bot, opening the last active thread in a Session. */
export function recentWork(work: readonly Destination[], omit: ReadonlySet<string> = new Set()): Destination[] {
  const group = (item: Destination) => item.kind === 'Thread' ? `session:${item.session}` : item.id;
  const seen = new Set(omit);
  for (const item of work) {
    if (item.request || omit.has(item.id)) seen.add(group(item));
  }
  return work.filter((item) => item.kind === 'Session' || item.kind === 'Thread' || item.kind === 'Bot')
    .filter((item) => item.state !== 'away' && item.state !== 'needsYou' && item.at && !omit.has(item.id))
    .sort((a, b) => (b.at ?? 0) - (a.at ?? 0) || Number(a.kind === 'Session') - Number(b.kind === 'Session'))
    .filter((item) => {
      const id = group(item);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
}

export const searchTerms = (query: string) => query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);

/** Names outrank metadata. A word may also match a branch, Host, tab title or last message. */
export function findWork(work: readonly Destination[], words: readonly string[]): Destination[] {
  const phrase = words.join(' ');
  return work.flatMap((item) => {
    const name = item.title.toLocaleLowerCase();
    const detail = `${name} ${item.kind} ${item.detail} ${item.request ?? ''}`.toLocaleLowerCase();
    const text = `${detail} ${item.keywords.toLocaleLowerCase()}`;
    if (!words.every((word) => text.includes(word))) return [];
    const score = name === phrase ? 0 : name.startsWith(phrase) ? 1 : name.includes(phrase) ? 2
      : words.every((word) => detail.includes(word)) ? 3 : 4;
    return [{ item, score }];
  }).sort((a, b) => a.score - b.score || (b.item.at ?? 0) - (a.item.at ?? 0)).map(({ item }) => item);
}
