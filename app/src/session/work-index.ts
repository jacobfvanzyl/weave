import { sessionKey, sessionOfKey, threadKey, type AppModel, type BotSummary, type SessionSummary } from '@/app/app-controller';
import type { ProjectLink } from '@/app/project-links';
import type { NoteTitle } from '@/app/notes';
import { processSelection, selection, type DecisionRef, type ThreadOverview } from '@/host/native-threads';
import type { ProcessSummary } from '@/host/work-pages';
import { botRowState, botRowSubscript, botSelection, type BotRowState } from './bots';
import { windowName } from '@/screen/screens';
import { terminalName } from '@/terminal/terminals';
import { screenOf, terminalOf } from './blocks';
import { tabBlocks } from './layout';
import { botSessionKey, containing, sessionLabel, threadTabs } from './sessions';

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
  | { kind: 'Thread'; key: string; session: string; native?: never }
  | { kind: 'Thread'; key: string; native: string; named: boolean; closed: boolean; decision?: DecisionRef }
  | { kind: 'Process'; key: string; process: string; terminal: boolean }
  | { kind: 'Note'; key: string }
  | { kind: 'Screen' | 'Terminal'; key: string; session: string }
  | { kind: 'App'; key: string; session: string; owner: string; hostId: string; binding: string; window: number; pid: number }
  | { kind: 'Tree'; key: string }
  | { kind: 'Project'; key: string; cloud?:boolean }
  | { kind: 'Host'; key: string }
  | { kind: 'Link'; key: string; link: ProjectLink }
);

const join = (...parts: (string | undefined)[]) => [...new Set(parts.filter(Boolean))].join(' · ');

/** Directory identity wins over the number of Blocks showing this work.
 * A Bot is one named Thread. A Terminal is one interactive Process. */
export function directoryWork(
  ids: readonly string[] | undefined, summaries: ReadonlyMap<string, ThreadOverview> | undefined,
  titles: ReadonlyMap<string, string> | undefined, bots: ReadonlyMap<string, string> | undefined,
  processes: readonly ProcessSummary[], threadsOK: boolean, processesOK: boolean,
  projects?:import('@/host/cloud-projects').Projects,
): Destination[] {
  const result: Destination[] = [];
  const catalog = projects?.library;
  if (catalog) {
    const counts = new Map<string, number>();
    for (const t of catalog.trees.values()) {
      if (t.project) counts.set(t.project, (counts.get(t.project) ?? 0) + 1);
      result.push({
        // Preserve saved pins from the original single-tree catalog.
        kind: 'Tree', key: t.id, id: 'project:' + t.id, title: t.name,
        detail: join('Working Tree', catalog.groups.get(t.project ?? '')?.name ?? 'No Project', t.id.slice(-8)),
        keywords: t.id, state: threadsOK ? undefined : 'away',
      });
    }
    for (const p of catalog.groups.values()) {
      const count = counts.get(p.id) ?? 0;
      result.push({
        kind: 'Project', cloud: true, key: p.id, id: 'project:' + p.id, title: p.name,
        detail: join('Project', count === 1 ? '1 Working Tree' : count + ' Working Trees'),
        keywords: p.id, state: threadsOK ? undefined : 'away',
      });
    }
  } else for (const project of projects?.items ?? []) result.push({
    kind:'Project',cloud:true,key:project.id,id:'project:'+project.id,title:project.name,
    detail:'Cloud Project · Working Tree',keywords:project.id, state: threadsOK?undefined:'away',
  });
  for (const id of ids ?? []) {
    const row = summaries?.get(id);
    const name = bots?.get(id);
    const decision = threadsOK ? row?.decision ?? undefined : undefined;
    const closed = row?.activity === 'closed';
    const state = !threadsOK ? 'away' : decision ? 'needsYou' : row?.activity === 'running' ? 'working' : 'idle';
    const key = selection(id);
    result.push({
      kind: 'Thread', key, id: key, native: id, named: !!name, closed, decision, state, at: row?.updatedAt || undefined,
      title: name ?? titles?.get(id) ?? row?.title ?? 'Thread ' + id.slice(-7),
      detail: join(name ? 'Bot' : 'Thread', projects?.threads.get(id)?.name, !threadsOK ? 'Disconnected' : closed ? 'Closed' :
        state === 'working' ? 'Running' : undefined, id.slice(-7)),
      keywords: id, request: decision && (decision.kind === 'approval' ? 'Approval required' : 'Question'),
    });
  }
  for (const p of processes) {
    const terminal = p.mode === 'terminal';
    const running = ['queued', 'starting', 'running', 'stopping', 'publishing'].includes(p.state);
    const key = processSelection(p.id);
    const status = p.state === 'conflict' ? 'Publication blocked' : p.state === 'unknown' ? 'Outcome unknown'
      : p.state[0].toUpperCase() + p.state.slice(1);
    result.push({
      kind: 'Process',
      key,
      id: key,
      process: p.id,
      terminal,
      title: p.name || (terminal ? 'Terminal' : 'Command'),
      at: p.createdAt,
      state: !processesOK ? 'away' : running ? 'working' : 'idle',
      detail: join(
        terminal ? 'Terminal' : 'Command',
        processesOK ? status : 'Disconnected',
        p.computer,
        p.tree === 'computer-only' ? 'Computer only' : (projects?.byId.get(p.tree)?.name ?? p.tree),
      ),
      keywords: join(p.id, p.mode, p.state, p.environment, p.directory),
    });
  }
  return result;
}

const noteDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
export function noteWork(titles: readonly NoteTitle[] | undefined): Destination[] {
  return (titles ?? []).map(({ id, title, updated }) => ({
    kind: 'Note', key: id, id: 'note:' + id, title: title.trim() || 'Untitled note',
    detail: join('On this device', noteDate.format(updated)),
    at: updated, keywords: 'Coppermind',
  }));
}

export function indexWork(model: AppModel, sessions: readonly SessionSummary[], links: readonly ProjectLink[] = []): Destination[] {
  const result: Destination[] = [];
  const threads = new Map(model.threads.map((thread) => [thread.key, thread]));
  const hosts = new Map(model.hosts.map((host) => [host.id, host]));
  const tabs = new Map<string, string>();
  for (const tab of threadTabs(sessions, model)) {
    for (const block of tab.blocks) tabs.set(block.thread, tab.name);
  }

  // Use only the Session documents we already have. Never enumerate the Mac's windows or
  // read terminal output to populate search. An open Session can be newer than its listing.
  const layouts = new Map((model.known ?? []).map((entry) => [sessionKey(entry.hostId, entry.directory), entry.layout]));
  if (model.session) layouts.set(model.session.key, model.session.layout);
  const terminals = new Map(model.session?.terminals?.map((terminal) => [terminal.id, terminal]));
  const addBlocks = (key: string, selection: string, owner: string, context: string, location: string, away: boolean, at?: number) => {
    for (const tab of layouts.get(key)?.tabs ?? []) {
      const blocks = tabBlocks(tab);
      const count = blocks.filter(terminalOf).length;
      let index = 0;
      for (const block of blocks) {
        const screen = screenOf(block);
        const terminal = terminalOf(block);
        if (!screen && !terminal) continue;
        if (terminal) index++;
        const live = terminal && key === model.session?.key ? terminals.get(terminal) : undefined;
        const destination = screen?.binding && screen.pid
          ? { kind: 'App' as const, owner, hostId: sessionOfKey(key).hostId, binding: screen.binding, pid: screen.pid, window: screen.window }
          : { kind: screen ? 'Screen' as const : 'Terminal' as const };
        const title = screen ? windowName(screen) : live ? terminalName(live) : count > 1 ? `Terminal ${index}` : 'Terminal';
        const detail = join(tab.title ?? undefined, context);
        result.push({
          id: `block:${JSON.stringify([selection, block.id])}`, key: block.id, ...destination, title, detail, session: selection,
          keywords: join(location, screen?.binding ? 'app window' : screen ? (screen.desktop ? 'display' : 'window') : 'shell'),
          at: live?.startedAt ?? at, state: away ? 'away' : live?.command?.running ? 'working' : 'idle',
        });
      }
    }
  };

  for (const bot of model.bots ?? []) {
    const host = hosts.get(bot.hostId);
    const state = host && host.status !== 'connected' ? 'away' : botRowState(bot, model.unread);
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
    const home = botSessionKey(bot, model.threads);
    if (home) addBlocks(home, key, bot.name, join(bot.name, bot.hostName), bot.home, state === 'away');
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
    addBlocks(session.key, session.key, session.git ? label : session.name, context, location, !!away, session.lastActivityAt);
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
    const connected = project.locations.some(({ hostId }) => hosts.get(hostId)?.status === 'connected');
    result.push({
      kind: 'Project', id: `project:${project.id}`, key: project.id, title: project.name,
      state: connected ? undefined : 'away',
      detail: connected ? 'Start a Session' : 'No connected location · Open Connections',
      keywords: project.locations.map(({ hostId, path }) => join(hosts.get(hostId)?.name, path)).join(' '),
    });
  }
  const projects = new Map(model.projects?.map(({ id, name }) => [id, name]));
  for (const link of links) {
    const project = projects.get(link.projectId);
    if (!project) continue;
    const address = new URL(link.href);
    result.push({
      kind: 'Link', id: `link:${link.id}`, key: link.id, link, title: link.name,
      detail: join(address.host, project), keywords: join(address.pathname, project),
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
  const current = waiting.findIndex((item) => item.kind === 'Thread' && !item.native ? item.key === front : item.key === selected);
  return waiting[(current + 1) % waiting.length];
}

/** One recent destination per Session or Bot, opening the last active thread in a Session. */
export function recentWork(work: readonly Destination[], omit: ReadonlySet<string> = new Set()): Destination[] {
  const group = (item: Destination) => item.kind === 'Thread' && item.native === undefined ? `session:${item.session}` : item.id;
  const seen = new Set(omit);
  for (const item of work) {
    if (item.request || omit.has(item.id)) seen.add(group(item));
  }
  return work.filter((item) => item.kind === 'Session' || item.kind === 'Thread' && !(item.native && item.closed)
      || item.kind === 'Bot' || item.kind === 'Process')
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

export const filters = {
  'is:waiting': 'Needs you', 'is:running': 'Running', 'is:unread': 'Unread', 'is:pinned': 'Pinned',
  'type:thread': 'Threads', 'type:session': 'Sessions', 'type:bot': 'Bots', 'type:project': 'Projects', 'type:tree': 'Working Trees',
  'type:command': 'Commands', 'type:note': 'Notes',
  'type:terminal': 'Terminals', 'type:app': 'Apps', 'type:screen': 'Screens', 'type:host': 'Hosts', 'type:link': 'Links',
} as const;

export type WorkFilter = keyof typeof filters;
export function parseSearch(query: string) {
  const terms = searchTerms(query).map((term) => (term === 'type:process' ? 'type:command' : term));
  const selected = terms.filter((term): term is WorkFilter => Object.hasOwn(filters, term));
  return { words: terms.filter((term) => !Object.hasOwn(filters, term)), selected };
}

export function filterWork(work: readonly Destination[], selected: WorkFilter[], pins: ReadonlySet<string>) {
  const kind = selected.some((term) => term.startsWith('type:'));
  const collapse = !kind && !selected.includes('is:pinned') && selected.some((term) => ['is:waiting', 'is:running', 'is:unread'].includes(term));
  const children = collapse ? new Set(work.flatMap((item) => item.kind === 'Thread' && item.native === undefined ? [`${item.state}:${item.session}`] : [])) : undefined;
  return work.filter((item) => {
    // Show the exact thread or Bot once. A type restriction can request the Session itself.
    if (item.kind === 'Session' && children?.has(`${item.state}:${item.key}`)) return false;
    return selected.every((term) => {
      switch (term) {
        case 'is:pinned': return pins.has(item.id);
        case 'is:waiting': return item.state === 'needsYou';
        case 'is:running': return item.state === 'working';
        case 'is:unread': return item.state === 'unread';
        case 'type:bot': return item.kind === 'Bot' || (item.kind === 'Thread' && !!item.native && item.named);
        case 'type:command': return item.kind==='Process';
        case 'type:terminal': return item.kind === 'Terminal' || (item.kind === 'Process' && item.terminal);
        default: return term === `type:${item.kind.toLowerCase()}`;
      }
    });
  });
}

/** Names outrank metadata. A word may also match a branch, Host, tab title or last message. */
function workScore(item: Destination, words: readonly string[], phrase: string) {
  const name = item.title.toLocaleLowerCase();
  if (item.kind === 'Note') {
    if (phrase === item.keywords.toLocaleLowerCase() || phrase === 'notes') return 4;
    if (!words.every(word => name.includes(word))) return;
    return name === phrase ? 0 : name.startsWith(phrase) ? 1 : name.includes(phrase) ? 2 : 3;
  }
  const detail = `${name} ${item.kind} ${item.detail} ${item.request ?? ''}`.toLocaleLowerCase();
  const text = `${detail} ${item.keywords.toLocaleLowerCase()}`;
  if (!words.every((word) => text.includes(word))) return;
  return name === phrase ? 0 : name.startsWith(phrase) ? 1 : name.includes(phrase) ? 2
    : words.every((word) => detail.includes(word)) ? 3 : 4;
}

/** A pinned search uses the palette's match rule without sorting every result on Home. */
export function workSearchSummary(work: readonly Destination[], query: string, pins: ReadonlySet<string>) {
  const { words, selected } = parseSearch(query);
  const candidates = selected.length ? filterWork(work, selected, pins) : work;
  const phrase = words.join(' ');
  const count = words.length ? candidates.reduce((total, item) => total + Number(workScore(item, words, phrase) !== undefined), 0) : candidates.length;
  const terms = query.split(/\s+/).filter((term) => !Object.hasOwn(filters, term.toLocaleLowerCase()));
  const title = [...selected.map((key) => filters[key]), terms.join(' ')].filter(Boolean).join(' · ');
  return { title, count };
}

export function findWork(work: readonly Destination[], words: readonly string[]): Destination[] {
  const phrase = words.join(' ');
  return work.flatMap((item) => {
    const score = workScore(item, words, phrase);
    return score === undefined ? [] : [{ item, score }];
  }).sort((a, b) => a.score - b.score || (b.item.at ?? 0) - (a.item.at ?? 0)).map(({ item }) => item);
}
