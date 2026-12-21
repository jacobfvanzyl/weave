import type { AppModel, SessionSummary } from '@/app/app-controller';
import type { NewSessionTarget } from '@/components/new-session-dialog';
import type { Destination } from '@/session/work-index';
import { containing } from '@/session/sessions';
import { worktreeTarget } from '@/session/worktree';

export const threadLink = (host: string, thread: string) => `weave://thread/${encodeURIComponent(host)}/${encodeURIComponent(thread)}`;

export type Navigate = {
  select(key?: string): void;
  search(query: string): void;
  reveal(key: string): void;
  block(session: string, id: string): void;
  start(target: NewSessionTarget): void;
  links(projectId: string): void;
  cloudProject?(id:string):void;
  manageBot(key: string): void;
  connections(): void;
};

export type WorkAction = { id: string; title: string } & (
  | { kind: 'copy'; value: string }
  | { kind: 'visit' | 'pin'; run(): void }
);

/** Label Return with the operation it will perform, especially when opening a result starts a flow. */
export function primaryAction(item: Destination) {
  if (item.request) return 'Review request';
  switch (item.kind) {
    case 'Host': return 'Show connections';
    case 'Tree': return 'Open Working Tree';
    case 'Project': return item.cloud?'Open Project':item.state === 'away' ? 'Open Connections' : 'New Session…';
    case 'Link': return 'Open in browser';
    case 'Thread': return 'Open thread';
    case 'Note': return 'Open note';
    case 'Process': return item.terminal ? 'Open Terminal' : 'Open command';
    case 'Terminal': return 'Go to terminal';
    case 'App': return 'Go to App Block';
    case 'Screen': return 'Go to Screen Block';
    case 'Session': return 'Open Session';
    case 'Bot': return 'Open Bot';
  }
}

/** Never route actions through commands that act on the Block behind the dialog. */
export function workActions(item: Destination, model: AppModel, sessions: readonly SessionSummary[],
  navigate: Navigate, pinned: boolean, togglePin: (id: string) => void): WorkAction[] {
  const actions: WorkAction[] = [
    { id: 'pin', title: pinned ? 'Unpin from Home' : 'Pin to Home', kind: 'pin', run: () => togglePin(item.id) },
  ];
  const visit = (id: string, title: string, run: () => void) => actions.push({ id, title, kind: 'visit', run });
  const copy = (id: string, title: string, value: string) => actions.push({ id, title, kind: 'copy', value });
  const links = (id: string) => visit('links', 'Manage Project links…', () => navigate.links(id));
  const host = (id: string) => model.hosts.find((value) => value.id === id && value.status === 'connected');
  switch (item.kind) {
    case 'Process':
      copy('process', 'Copy command ID', item.process);
      break;
    case 'Note':
      // The title and note ID are device-local. No share link or Host actions.
      break;
    case 'Link':
      copy('url', 'Copy link address', item.link.href);
      links(item.link.projectId);
      break;
    case 'Terminal':
    case 'App':
    case 'Screen':
    case 'Thread':
    case 'Session': {
      if (item.kind === 'Thread' && item.native !== undefined) {
        copy('thread', 'Copy Thread link', threadLink('native', item.native));
        copy('id', 'Copy Thread ID', item.native);
        break;
      }
      if (item.kind === 'Thread') {
        const thread = model.threads.find((thread) => thread.key === item.key);
        if (thread) copy('thread', 'Copy thread link', threadLink(thread.hostId, thread.threadId));
      }
      if (item.kind !== 'Session') {
        visit('session', 'Open containing Session', () => navigate.select(item.session));
      }
      const session = sessions.find(({ key }) => key === (item.kind === 'Session' ? item.key : item.session));
      if (!session) break;
      const { hostId, git, directory } = session;
      const project = containing(model.projects ?? [], hostId, directory, git?.repo);
      if (git && host(hostId)?.canWorktree) {
        visit('worktree', git.branch ? 'New worktree from here…' : 'New worktree…', () => navigate.start(
          worktreeTarget(model.projects, hostId, git.repo, git.branch),
        ));
      }
      copy('directory', 'Copy directory', directory);
      if (git?.branch) copy('branch', 'Copy branch name', git.branch);
      if (project) links(project.id);
      break;
    }
    case 'Tree': copy('tree', 'Copy Working Tree ID', item.key); break;
    case 'Project': {
      if(item.cloud) {copy('project','Copy Project ID',item.key);break;}
      const project = model.projects?.find(({ id }) => id === item.key);
      if (project?.kind === 'git' && project.locations.some(({ hostId }) => host(hostId)?.canWorktree)) {
        visit('worktree', 'New worktree…', () => navigate.start({ projectId: project.id, newWorktree: true }));
      }
      links(item.key);
      break;
    }
    case 'Bot':
      visit('bot', 'Manage Bot and schedules…', () => navigate.manageBot(item.key));
      if (item.bot.thread) copy('thread', 'Copy thread link', threadLink(item.bot.hostId, item.bot.thread));
      copy('directory', 'Copy home directory', item.bot.home);
      break;
    case 'Host':
      if (host(item.key)) visit('start', 'New Session on this Host…', () => navigate.start({ hostId: item.key }));
      break;
  }
  return actions;
}
