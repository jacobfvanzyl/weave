import { sessionKey } from '@/app/app-controller';
import { selection } from '@/host/native-threads';
// New Session (WVE-220): a Project first, then what the Session starts with. A Session is a
// directory on one Host, so a Project gives both; "Other directory" is for one no Project has.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, AddSquareIcon, BubbleChatIcon, Folder01Icon, FolderAddIcon, FolderOpenIcon, GitBranchIcon, Search01Icon } from '@hugeicons/core-free-icons';
import type { AppController, CreatedThread, ProjectSummary, SessionSummary, StartedTerminal } from '@/app/app-controller';
import { lastUsedFirst, loadLastChoices, saveLastChoices } from '@/app/last-choices';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { useResultCursor } from '@/components/use-result-cursor';
import { knownDirectories } from '@/app/thread-list';
import { type CloneProjectTarget, cloneableHosts } from '@/components/clone-project-dialog';
import { DirectoryPicker } from '@/components/directory-picker';
import { NativeSelect, PickerField, parentOf } from '@/components/fields';
import { useWorktreeChoice } from '@/components/use-worktree-choice';
import { firstMessageRecovery } from '@/chat/composer-drafts';
import { WorktreeBasePicker } from '@/components/worktree-base-picker';
import { WorktreeFields } from '@/components/worktree-fields';
import { Textarea } from '@/components/ui/textarea';
import { WorktreePicker } from '@/components/worktree-picker';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { directoryName } from '@/lib/display-path';
import { cn } from '@/lib/utils';
import { projectsByUse } from '@/session/sessions';

/** What New Session opens for: nothing chosen, a Project, or a directory to pick on a Host. */
export type NewSessionTarget = { projectId?: string; hostId?: string; directory?: string; newWorktree?: boolean; localBase?: string };

/** What a Session starts with, as the select's value: an agent's id, or a terminal. */
const TERMINAL = '\u0000terminal';

type Row = { id: string; kind: 'project'; project: ProjectSummary } | { id: 'add' | 'other'; kind: 'add' | 'other' };

export function NewSessionDialog({ controller, sessions, target, suspended, onClose, onCreated, onStarted, onAddProject, onCloneProject }: {
  controller: AppController;
  /** The Sessions there are, which say which Projects were worked in last. */
  sessions: readonly SessionSummary[];
  target?: NewSessionTarget;
  /** Another sheet is adding a Project or cloning this one. Keep this draft alive. */
  suspended?: boolean;
  onClose(): void;
  /** The thread it started, and the Session it's in, before it closes. */
  onCreated?(created: CreatedThread): void;
  /** The terminal it started instead, and the Session it's in. */
  onStarted?(started: StartedTerminal): void;
  /** Asks for a Project to be added, which New Session then opens with. */
  onAddProject?(): void;
  /** Clones a git Project onto a connected Host that doesn't have it yet, then returns here. */
  onCloneProject?(target: CloneProjectTarget): void;
}) {
  const { model, actions } = controller;
  const connected = model.hosts.filter(({ status }) => status === 'connected');
  const isConnected = (id: string) => connected.some((host) => host.id === id);
  const projects = useMemo(() => projectsByUse(model.projects ?? [], sessions), [model.projects, sessions]);
  const canAdd = Boolean(model.canManageProjects && actions.addProject && onAddProject);
  // Without Projects, and no way to add one, there's only a directory to choose.
  const lists = projects.length > 0 || canAdd;
  const [view, setView] = useState<'projects' | 'form' | 'directory' | 'worktree' | 'base'>('projects');
  const [projectId, setProjectId] = useState<string>();
  const [hostId, setHostId] = useState('');
  const [directory, setDirectory] = useState('');
  const [start, setStart] = useState('');
  const [query, setQuery] = useState('');
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [starting, setStarting] = useState(false);
  // Connections and navigation can replace the dialog while Git is working.
  // A late completion must never launch from or dismiss the next form.
  const pending = useRef<symbol | undefined>(undefined);
  const dispatcher = model.dispatcher?.id;
  useLayoutEffect(() => () => { pending.current = undefined; }, [target, dispatcher]);
  const failure = useRef<HTMLDivElement>(null);
  useEffect(() => { if (error) failure.current?.scrollIntoView?.({ block: 'nearest' }); }, [error]);
  const project = projectId ? projects.find(({ id }) => id === projectId) : undefined;
  const host = connected.find(({ id }) => id === hostId);
  const agents = model.native?.managed ? [{ id: 'native', name: 'Thread' }] : actions.createFixtureThread ? model.agents[hostId] ?? [] : [];
  const canTerminal = Boolean(host?.canTerminals && actions.startTerminal);
  const cwd = directory.trim();
  const online = Boolean(host && (!projectId || project?.locations.some((there) => there.hostId === hostId && there.path === cwd)));

  /** What a Session on `on` starts with unless the person says: what this device started with last, where that Host has it. */
  const startOn = (on: string) => {
    const last = loadLastChoices();
    const there = connected.find(({ id }) => id === on);
    if (last.terminal && there?.canTerminals && actions.startTerminal) return TERMINAL;
    if (model.native?.managed) return 'native';
    return lastUsedFirst(model.agents[on] ?? [], last.agentId)[0]?.id ?? (there?.canTerminals && actions.startTerminal ? TERMINAL : '');
  };
  const onHost = (on: string, at?: string) => {
    setHostId(on);
    // Outside a Project, the directory the Host's threads used last, as a place to start from.
    setDirectory(at ?? knownDirectories(model.threads, on)[0] ?? '');
    setStart((previous) => {
      const available = previous === TERMINAL
        ? !!actions.startTerminal && connected.some((host) => host.id === on && host.canTerminals)
        : previous === 'native' ? model.native?.managed
        : model.agents[on]?.some((agent) => agent.id === previous);
      return available ? previous : startOn(on);
    });
  };
  const chooseProject = (chosen: ProjectSummary, preferredHostId?: string) => {
    const location = (preferredHostId
      ? chosen.locations.find((there) => there.hostId === preferredHostId && isConnected(there.hostId))
      : undefined) ?? chosen.locations.find((there) => isConnected(there.hostId));
    setProjectId(chosen.id);
    onHost(location?.hostId ?? '', location?.path);
    setError(undefined);
    setView('form');
  };
  const chooseOther = (on?: string, path?: string) => {
    const last = loadLastChoices().hostId;
    setProjectId(undefined);
    onHost(on ?? connected.find(({ id }) => id === last)?.id ?? connected[0]?.id ?? '', path);
    setError(undefined);
    setView('form');
  };

  // Returning from a sheet can replace the destination while this form stays open.
  // Reset the draft only when the person actually closes it or changes pairing.
  useLayoutEffect(() => {
    setHostId('');
    setDirectory('');
    setProjectId(undefined);
    setStart('');
    setMessage(undefined);
  }, [!!target, dispatcher]);

  useEffect(() => {
    if (!target) return;
    setQuery('');
    cursor.reset();
    setError(undefined);
    setStarting(false);
    const named = target.projectId ? projects.find(({ id }) => id === target.projectId) : undefined;
    if (named) chooseProject(named, target.hostId);
    else if (target.hostId || !lists) chooseOther(target.hostId, target.directory);
    else setView('projects');
    // Choices reset only when the dialog opens for a new target, not as the lists change.
  }, [target, dispatcher]);

  const listBases = host?.canListBases ? actions.listWorktreeBases : undefined;
  const worktree = useWorktreeChoice({
    actions,
    on: target !== undefined,
    projectId,
    hostId,
    cwd,
    canWorktree: Boolean(online && host?.canWorktree),
    immediate: Boolean(project || host?.canBrowse),
    list: listBases,
    preferNew: target?.newWorktree,
    localBase: target?.hostId === hostId && (target.projectId ? target.projectId === projectId : target.directory === cwd) ? target.localBase : undefined,
  });
  const { repository, chosen, recovered } = worktree;
  useEffect(() => {
    if ((view === 'base' || view === 'worktree') && !repository) setView('form');
  }, [repository, view]);

  const words = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  const hostNames = (listed: ProjectSummary) => listed.locations.map(({ hostId: on }) => model.hosts.find(({ id }) => id === on)?.name ?? on).join(', ');
  const rows: Row[] = [
    ...projects
      .filter((listed) => words.every((word) => `${listed.name} ${hostNames(listed)}`.toLocaleLowerCase().includes(word)))
      .map((listed): Row => ({ id: 'project:' + listed.id, kind: 'project', project: listed })),
    ...(canAdd ? [{ id: 'add', kind: 'add' } as const] : []),
    { id: 'other', kind: 'other' },
  ];
  const pick = (row: Row) => {
    // Looking at the list must not reset the Host, checkout, or a pending retry.
    if ((row.kind === 'project' && row.project.id === projectId) || (row.kind === 'other' && !projectId && hostId)) {
      setView('form');
    } else if (row.kind === 'project') chooseProject(row.project);
    else if (row.kind === 'other') chooseOther();
    else onAddProject?.();
  };

  const cursor = useResultCursor(view === 'projects' && target ? rows : [], pick);
  const available = start === TERMINAL ? canTerminal : agents.some(({ id }) => id === start);
  const missingRepo = worktree.requiresRepository && !repository && cwd && !worktree.loading && !worktree.error && online;
  const ready = online && Boolean(cwd) && available && !starting && worktree.canStart && !missingRepo;
  const firstMessage = start !== TERMINAL && message?.trim() ? message : undefined;
  const creatingCheckout = worktree.making || !!worktree.existingBranch;

  const create = async (event: FormEvent) => {
    event.preventDefault();
    if (!target || !ready || view !== 'form' || pending.current) return;
    const attempt = Symbol();
    const recover = firstMessage && firstMessageRecovery(firstMessage);
    pending.current = attempt;
    const active = () => pending.current === attempt;
    setError(undefined);
    setStarting(true);
    try {
      const destination = await worktree.prepare(active);
      if (!active() || !destination) return;
      if (!worktree.isCurrent()) throw new Error('The Host connection changed. Check this location and try again.');
      if (start === TERMINAL) {
        const started = await actions.startTerminal?.({ hostId, directory: destination });
        if (!active()) return;
        saveLastChoices({ terminal: true, ...(project ? {} : { hostId }) });
        if (started) onStarted?.(started);
      } else if (start === 'native' && model.native?.managed) {
        const id = await model.native.create(crypto.randomUUID());
        if (!active()) return;
        saveLastChoices({ terminal: false, ...(project ? {} : { hostId }) });
        onCreated?.({ key: selection(id), sessionKey: sessionKey(hostId, destination) });
      } else if (actions.createFixtureThread) {
        const created = await actions.createFixtureThread({ hostId, cwd: destination, agentId: start });
        if (created && firstMessage && recover) {
          const { forThread } = actions;
          await recover(created.key, active() && worktree.isCurrent() && forThread
            ? () => forThread(created.key).send(firstMessage) : undefined);
        }
        if (!active()) return;
        saveLastChoices({ agentId: start, terminal: false, ...(project ? {} : { hostId }) });
        if (created) onCreated?.(created);
      }
      onClose();
    } catch (cause) {
      if (active()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (active()) {
        pending.current = undefined;
        setStarting(false);
      }
    }
  };

  // A Project's Hosts that are connected: more than one, and the person says which.
  const places = project?.locations.filter((there) => isConnected(there.hostId)) ?? [];
  const hostChoices = project ? connected.filter(({ id }) => places.some((there) => there.hostId === id)) : connected;
  const cloneTargets = project && model.canCloneProjects && actions.cloneProject && onCloneProject
    ? cloneableHosts(model.hosts, project)
    : [];
  const cloneLabel = cloneTargets.length === 1 ? `Clone to ${cloneTargets[0].name}…` : 'Clone to another Host…';
  const startClone = () => {
    if (!project || !onCloneProject) return;
    onCloneProject({ project });
  };
  const list = view === 'projects';
  const form = view === 'form';

  return (
    <Dialog open={target !== undefined && !suspended} onOpenChange={(open) => { if (!open && !starting) onClose(); }}>
      <DialogContent initialFocus={softKeyboard() ? false : undefined} showCloseButton={!starting}
        className={cn('max-h-[calc(var(--app-height)-2rem)] w-[min(28rem,calc(100%-1.5rem))] max-w-none grid-cols-[minmax(0,1fr)] overflow-y-auto overscroll-contain rounded-2xl p-5 sm:max-w-md', list && 'gap-3', form && 'flex flex-col gap-0 overflow-hidden p-0')}>
        <DialogHeader className={form ? 'shrink-0 px-5 pt-4 pb-2.5' : undefined}>
          <DialogTitle className='flex items-center gap-2 text-base'>
            <HugeiconsIcon icon={view === 'directory' ? Folder01Icon : view === 'worktree' || view === 'base' ? GitBranchIcon : AddSquareIcon} strokeWidth={1.7} className='size-5 text-primary' />
            {view === 'directory' ? 'Choose a directory' : view === 'base' ? 'Start from' : view === 'worktree' ? 'Choose a worktree' : 'New Session'}
          </DialogTitle>
          <DialogDescription className='sr-only'>A Project, or another directory on one of your Hosts, and what to start in it.</DialogDescription>
        </DialogHeader>
        {list && (
          <>
            <div className='relative min-w-0'>
              <HugeiconsIcon icon={Search01Icon} strokeWidth={1.8} className='pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground' />
              <Input {...cursor.input} aria-label='Find a Project' placeholder='Find a Project' autoFocus={!softKeyboard()} value={query}
                autoComplete='off' autoCorrect='off' autoCapitalize='off' className='h-10 rounded-lg pl-9 md:text-sm pointer-coarse:h-11'
                onChange={(event) => { cursor.reset(); setQuery(event.target.value); }} />
            </div>
            <ul id={cursor.listId} role='listbox' aria-label='Projects' className='grid max-h-[min(50dvh,calc(var(--app-height)-10rem))] min-h-12 gap-0.5 overflow-y-auto overscroll-contain'>
              {rows.map((row, index) => (
                <li key={row.id} {...cursor.option(row, index)}
                  className={cn('flex min-h-9 min-w-0 cursor-default items-center gap-2 rounded-lg px-2.5 py-1.5 text-sm aria-selected:bg-muted pointer-coarse:min-h-11',
                    row.kind !== 'project' && rows[index - 1]?.kind === 'project' && 'mt-1')}>
                  <HugeiconsIcon icon={row.kind === 'project' ? Folder01Icon : row.kind === 'add' ? FolderAddIcon : FolderOpenIcon} strokeWidth={1.75}
                    className={cn('size-3.5 shrink-0', row.kind === 'project' ? 'text-green' : 'text-icon-muted')} aria-hidden />
                  {row.kind === 'project'
                    ? (
                      <>
                        <span className='min-w-0 truncate font-medium'>{row.project.name}</span>
                        <span className='ml-auto max-w-[50%] min-w-0 truncate text-xs text-muted-foreground'>
                          {row.project.locations.some((there) => isConnected(there.hostId)) ? hostNames(row.project) : `${hostNames(row.project) || 'no Host'}, not connected`}
                        </span>
                      </>
                    )
                    : <span className='min-w-0 truncate'>{row.kind === 'add' ? 'Add Project…' : 'Other directory…'}</span>}
                </li>
              ))}
            </ul>
          </>
        )}
        {view === 'directory' && (
          <DirectoryPicker
            list={(input) => actions.listDirectory({ hostId, ...input })}
            start={cwd || undefined}
            recent={knownDirectories(model.threads, hostId)}
            onChoose={(path) => {
              setDirectory(path);
              setView('form');
            }}
            onCancel={() => setView('form')}
          />
        )}
        {view === 'worktree' && repository && (
          <WorktreePicker
            repository={repository}
            selected={worktree.existingBranch ? undefined : chosen?.path}
            hostId={hostId}
            list={listBases}
            onCheckout={(branch, requireLocal) => { worktree.checkout(branch, requireLocal); setError(undefined); setView('form'); }}
            onChoose={(path) => {
              worktree.choose(path);
              setError(undefined);
              setView('form');
            }}
            onCancel={() => setView('form')}
          />
        )}
        {view === 'base' && repository && (
          <WorktreeBasePicker worktree={worktree} hostId={hostId} list={listBases}
            onBack={() => setView('form')} />
        )}
        <form aria-label='New Session' className={cn('flex min-h-0 min-w-0 flex-col', !form && 'hidden')} onSubmit={create}>
          <div className='min-h-0 overflow-y-auto overscroll-contain px-5 pt-1 pb-3 [scroll-padding-block:1rem]'>
            <fieldset disabled={starting} className='grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3.5'>
              {lists && (
                <div className='grid gap-1.5'>
                  <div className='flex min-w-0 items-baseline justify-between gap-2'>
                    <Label htmlFor='new-session-project'>Project</Label>
                    {hostChoices.length === 1 && host && <span className='truncate text-xs text-muted-foreground'>On {host.name}</span>}
                  </div>
                  <PickerField id='new-session-project' icon={project ? Folder01Icon : FolderOpenIcon} iconClassName={project ? 'text-green' : undefined} onOpen={() => setView('projects')}>
                    {project ? <span className='min-w-0 truncate font-medium'>{project.name}</span> : <span className='truncate text-muted-foreground'>Other directory</span>}
                  </PickerField>
                </div>
              )}
              {project && places.length === 0 && (
                <div className='grid gap-2'>
                  <Alert><AlertDescription>{hostNames(project) ? `${project.name} is on ${hostNames(project)}, which isn't connected.` : `${project.name} has no location on a Host.`}</AlertDescription></Alert>
                  {cloneTargets.length > 0 && (
                    <Button type='button' variant='outline' onClick={startClone}>
                      <HugeiconsIcon icon={GitBranchIcon} strokeWidth={1.75} />
                      {cloneLabel}
                    </Button>
                  )}
                </div>
              )}
              {!online && (!project || places.length > 0) && (
                <Alert><AlertDescription>{projectId && !project
                  ? 'This Project is no longer listed. Choose another Project.'
                  : 'This location is no longer available. Choose a connected Host or reopen New Session.'}</AlertDescription></Alert>
              )}
              {(hostChoices.length > 1 || (!online && hostChoices.length > 0) || (project && places.length > 0 && cloneTargets.length > 0)) && (
                <div className='grid gap-1.5'>
                  <div className='flex items-center justify-between gap-2'>
                    <Label htmlFor='new-session-host'>Host</Label>
                    {project && cloneTargets.length > 0 && (
                      <Button type='button' variant='ghost' size='sm' className='h-6 px-2 text-xs text-muted-foreground' onClick={startClone}>
                        <HugeiconsIcon icon={GitBranchIcon} strokeWidth={1.75} className='size-3.5' />
                        {cloneLabel}
                      </Button>
                    )}
                  </div>
                  {(hostChoices.length > 1 || !online) && (
                    <NativeSelect id='new-session-host' value={online ? hostId : ''} onChange={(event) => {
                      const on = event.target.value;
                      onHost(on, project?.locations.find((there) => there.hostId === on)?.path);
                    }}>
                      {!online && <option value='' disabled>Choose a Host</option>}
                      {hostChoices.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                    </NativeSelect>
                  )}
                </div>
              )}
              {!project && (
                <div className='grid gap-1.5'>
                  <Label htmlFor='new-session-directory'>Directory</Label>
                  {host?.canBrowse
                    ? (
                        <PickerField id='new-session-directory' icon={Folder01Icon} title={cwd || undefined} onOpen={() => setView('directory')}>
                          {cwd
                            ? (
                                <>
                                  <span className='max-w-[75%] shrink-0 truncate font-medium'>{directoryName(cwd)}</span>
                                  <span className='min-w-0 truncate text-muted-foreground'>{parentOf(cwd)}</span>
                                </>
                              )
                            : <span className='text-muted-foreground'>Choose a directory…</span>}
                        </PickerField>
                      )
                    : (
                        // A Host that can't list its directories takes a path as typed.
                        <Input id='new-session-directory' required className='h-9 rounded-lg md:text-sm pointer-coarse:h-11' autoCapitalize='off' autoCorrect='off' placeholder='/Users/you/project'
                          value={directory} onChange={(event) => setDirectory(event.target.value)} />
                      )}
                </div>
              )}
              <WorktreeFields worktree={worktree} open={setView} limitedHost={!listBases ? host?.name : undefined} />
              {missingRepo && <p role='alert' className='text-warning'>Choose a Git repository on a Host that supports worktrees.</p>}
              <div className='grid gap-1.5'>
                <Label htmlFor='new-session-start'>Start with</Label>
                <NativeSelect id='new-session-start' value={start} onChange={(event) => setStart(event.target.value)}>
                  {!available && <option value={start} disabled>{agents.length || canTerminal ? 'Choose how to start' : 'No Thread directory or terminal available'}</option>}
                  {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  {canTerminal && <option value={TERMINAL}>Terminal</option>}
                </NativeSelect>
              </div>
              {actions.createFixtureThread && start !== 'native' && start !== TERMINAL && actions.forThread && (message === undefined ? (
                <Button className='w-fit px-1 text-xs text-muted-foreground pointer-coarse:h-10' type='button' variant='ghost' onClick={() => setMessage('')}>
                  <HugeiconsIcon icon={BubbleChatIcon} strokeWidth={1.7} />Add a first message
                </Button>
              ) : (
                <div className='grid min-w-0 gap-1.5'>
                  <Label htmlFor='new-session-message'>First message</Label>
                  <Textarea id='new-session-message' autoFocus rows={3} value={message} onChange={(event) => setMessage(event.target.value)}
                    className='max-h-40 min-h-20 rounded-lg px-3 py-2 md:text-sm/relaxed' placeholder='What should the agent work on?' />
                </div>
              ))}
              {error && (
                <Alert ref={failure} variant='destructive'><AlertDescription className='whitespace-pre-wrap wrap-anywhere'>
                  {error}
                  {worktree.created && chosen === worktree.created && <p className='mt-1 text-foreground'>The worktree was created. Retry here to use it.</p>}
                  {recovered && (
                    <Button type='button' variant='outline' title={recovered.path} className='mt-2 flex max-w-full text-foreground pointer-coarse:h-11'
                      onClick={() => { worktree.choose(recovered.path); setError(undefined); }}>
                      <span className='truncate'>Use existing worktree · {recovered.branch}</span>
                    </Button>
                  )}
                </AlertDescription></Alert>
              )}
            </fieldset>
          </div>
          <DialogFooter className='shrink-0 flex-row justify-end border-t px-5 py-3'>
            <Button type='button' variant='ghost' size='lg' className='rounded-lg pointer-coarse:h-11' disabled={starting} onClick={onClose}>Cancel</Button>
            <Button type='submit' busy={starting} size='lg' className='min-w-0 rounded-lg px-3 pointer-coarse:h-11' disabled={!ready}>
              {!starting && <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />}
              {starting ? 'Starting…' : firstMessage ? 'Start and send' : creatingCheckout ? 'Create and start' : 'Start'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
