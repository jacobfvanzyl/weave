import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  Add01Icon,
  ArrowLeft01Icon,
  BubbleChatIcon,
  ComputerTerminal01Icon,
  Folder01Icon,
  RefreshIcon,
} from '@hugeicons/core-free-icons';
import type { CloudProject } from '@/host/cloud-projects';
import type { NativeThreads } from '@/host/native-threads';
import { ProjectGit } from './project-git';
import { FolderImport } from './project-import';
import { ProjectSync } from './project-sync';
import { Button } from './ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './ui/dialog';
import { Input } from './ui/input';
import { Spinner } from './ui/spinner';

const noState = () => undefined;
const noSubscription = () => () => {};
export function useProjects(client?: NativeThreads) {
  return useSyncExternalStore(client?.subscribe ?? noSubscription, client?.projects?.get ?? noState);
}

type PickProps = {
  client: NativeThreads;
  project?: CloudProject;
  choose(p?: CloudProject): void;
  disabled?: boolean;
};
export function ProjectField({ client, project, choose, disabled }: PickProps) {
  const projects = useProjects(client);
  const service = useSyncExternalStore(client.subscribeService ?? noSubscription, client.service ?? noState);
  if (!service?.projects) return null;
  return (
    <label className='grid min-w-0 gap-1.5 text-xs font-medium text-muted-foreground'>
      Project
      <select
        className='h-9 w-full min-w-0 truncate rounded-lg border border-input bg-background px-2 text-sm font-normal text-foreground pointer-coarse:h-11'
        value={project?.id ?? ''}
        disabled={disabled || !projects}
        onChange={(e) => choose(projects?.byId.get(e.target.value))}
      >
        <option value=''>Original Working Tree</option>
        {projects?.items.map((p) => (
          <option key={p.id} value={p.id}>
            {p.name}
          </option>
        ))}
      </select>
    </label>
  );
}

type Props = {
  client: NativeThreads;
  initial?: string;
  onThread(id: string): void;
  onFiles(project?: CloudProject): void;
  onProcess(project: CloudProject): void;
  onClose(): void;
};

export function CloudProjectsDialog({ client, initial, onThread, onFiles, onProcess, onClose }: Props) {
  const projects = useProjects(client);
  const [id, select] = useState(initial);
  const project = id ? projects?.byId.get(id) : undefined;
  const [panel, open] = useState<'folder' | 'github' | 'git' | 'sync'>();
  const [imported, setImported] = useState<{ approval: string; include: boolean }>();
  const [start, source] = useState<'empty' | 'folder' | 'github'>('empty');
  const [adding, add] = useState(false);
  const [name, rename] = useState('');
  const [busy, wait] = useState(false);
  const [error, report] = useState('');
  const [revision, refresh] = useState(0);
  const attempt = useRef<{ input: string; key: string }>(null);
  const alive = useRef(false);
  const titles = useSyncExternalStore(client.subscribe, client.titles);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    let live = true;
    report('');
    void client.projects.refresh().catch((e) => {
      if (live) report(String(e));
    });
    return () => {
      live = false;
    };
  }, [client, revision]);
  const linked = project ? [...(projects?.threads ?? [])].filter(([, p]) => p.id === project.id) : [];
  const pick = (next?: string) => {
    report('');
    open(undefined);
    setImported(undefined);
    select(next);
    add(false);
  };
  async function create() {
    const input = project?.id ?? name.trim();
    if (!input || busy) return;
    wait(true);
    report('');
    if (attempt.current?.input !== input) attempt.current = { input, key: crypto.randomUUID() };
    const { key } = attempt.current;
    try {
      if (project) {
        const thread = await client.create(key, project);
        if (alive.current) onThread(thread);
      } else {
        const result = await client.projects.create(key, input);
        if (alive.current) {
          pick(result.id);
          if (start !== 'empty') open(start);
          source('empty');
          rename('');
        }
      }
      attempt.current = null;
    } catch (e) {
      report(e instanceof Error ? e.message : 'Could not confirm creation. Retry the same request.');
    } finally {
      wait(false);
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent className='flex max-h-[85dvh] min-w-0 flex-col overflow-y-auto sm:max-w-lg pointer-coarse:[&_button]:min-h-11 pointer-coarse:[&_button]:min-w-11'>
        <DialogHeader>
          <DialogTitle className='flex min-w-0 items-center gap-2 pr-7'>
            {(id || adding) && (
              <Button
                variant='ghost'
                size='icon'
                aria-label={panel ? 'Back to Project' : 'All Projects'}
                disabled={busy}
                onClick={() => (panel ? open(undefined) : pick())}
              >
                <HugeiconsIcon icon={ArrowLeft01Icon} />
              </Button>
            )}
            <span className='truncate'>{adding ? 'New Project' : (project?.name ?? 'Projects')}</span>
          </DialogTitle>
          <DialogDescription>
            {project
              ? panel === 'sync'
                ? 'Two-way sync between this Mac and the Project’s Working Tree.'
                : panel === 'folder'
                  ? 'Import a copy from this Mac. The original folder stays on this Mac.'
                  : panel === 'git' || panel === 'github'
                    ? 'Review changes shared by this Project. Only an approved push changes GitHub.'
                    : 'Threads and Processes in this Project share its Working Tree.'
              : adding
                ? 'Each Project gets its own Working Tree. Review files before importing them.'
                : 'Choose a Project to work on across your devices.'}
          </DialogDescription>
        </DialogHeader>
        {error && (
          <p role='alert' className='text-sm text-destructive wrap-anywhere'>
            {error}
          </p>
        )}
        {adding ? (
          <form
            className='grid gap-4'
            onSubmit={(e) => {
              e.preventDefault();
              void create();
            }}
          >
            <label className='grid gap-1.5 text-sm'>
              Project name
              <Input
                autoFocus
                maxLength={80}
                required
                value={name}
                disabled={busy}
                onChange={(e) => rename(e.target.value)}
                placeholder='My project'
              />
            </label>
            {(client.service().folder || client.service().git) && (
              <fieldset className='grid gap-2 text-sm'>
                <legend className='mb-2'>Start with</legend>
                {(['empty', 'folder', 'github'] as const).map(
                  (item) =>
                    (item === 'empty' ||
                      (item === 'folder' ? client.service().folder : client.service().git)) && (
                      <label key={item} className='flex items-center gap-2 py-1'>
                        <input
                          type='radio'
                          name='source'
                          checked={item === start}
                          disabled={busy}
                          onChange={() => source(item)}
                        />
                        {
                          { empty: 'Empty Working Tree', folder: 'Mac folder', github: 'GitHub repository' }[
                            item
                          ]
                        }
                      </label>
                    ),
                )}
              </fieldset>
            )}
            <Button busy={busy} disabled={!name.trim()} type='submit'>
              Create Project
            </Button>
          </form>
        ) : project && (panel === 'github' || panel === 'git') ? (
          <ProjectGit
            key={project.id}
            project={project}
            repository={client.projects}
            importing={panel === 'github'}
            busy={busy}
            wait={wait}
            onDone={() => open(undefined)}
            onFiles={() => onFiles(project)}
          />
        ) : project && panel === 'sync' && client.projectSync ? (
          <ProjectSync
            key={project.id}
            send={client.projectSync}
            project={project.id}
            imported={imported}
            onFiles={() => onFiles(project)}
          />
        ) : project && panel === 'folder' && client.projectFolder ? (
          <FolderImport
            key={project.id}
            project={project}
            send={client.projectFolder}
            onSync={
              client.service().sync
                ? (approval, include) => {
                    setImported({ approval, include });
                    open('sync');
                  }
                : undefined
            }
            busy={busy}
            wait={wait}
            onFiles={() => onFiles(project)}
            onDone={() => open(undefined)}
          />
        ) : project ? (
          <>
            <div className='flex flex-wrap gap-2'>
              <Button busy={busy} className='flex-1 pointer-coarse:h-11' onClick={() => void create()}>
                <HugeiconsIcon icon={BubbleChatIcon} />
                New Thread
              </Button>
              <Button
                variant='outline'
                disabled={busy}
                className='flex-1 pointer-coarse:h-11'
                onClick={() => onFiles(project)}
              >
                <HugeiconsIcon icon={Folder01Icon} />
                Files
              </Button>
              {client.service().compute && (
                <Button
                  className='flex-1 pointer-coarse:h-11'
                  variant='outline'
                  disabled={busy}
                  onClick={() => onProcess(project)}
                >
                  <HugeiconsIcon icon={ComputerTerminal01Icon} />
                  New Process
                </Button>
              )}
            </div>
            <div className='flex flex-wrap gap-2 empty:hidden'>
              {client.service().git && (
                <Button variant='outline' disabled={busy} onClick={() => open('git')}>
                  Git
                </Button>
              )}
              {client.service().git && (
                <Button variant='outline' disabled={busy} onClick={() => open('github')}>
                  Import GitHub
                </Button>
              )}
              {client.service().folder && (
                <Button variant='outline' disabled={busy} onClick={() => open('folder')}>
                  Import folder
                </Button>
              )}
              {client.service().sync && (
                <Button
                  variant='outline'
                  disabled={busy}
                  onClick={() => {
                    setImported(undefined);
                    open('sync');
                  }}
                >
                  Folder sync
                </Button>
              )}
            </div>
            <section aria-label='Project Threads' className='grid min-w-0 gap-1 border-t pt-3'>
              <h3 className='text-xs font-medium text-muted-foreground'>Threads</h3>
              {linked.reverse().map(([thread]) => (
                <Button
                  key={thread}
                  variant='ghost'
                  className='min-w-0 justify-start px-2 pointer-coarse:h-11'
                  disabled={busy}
                  onClick={() => onThread(thread)}
                >
                  <HugeiconsIcon icon={BubbleChatIcon} />
                  <span className='truncate'>{titles.get(thread) ?? 'Thread ' + thread.slice(-7)}</span>
                </Button>
              ))}
              {!linked.length && <p className='py-1 text-sm text-muted-foreground'>No Threads yet.</p>}
            </section>
          </>
        ) : (
          <>
            <div className='flex justify-between gap-2'>
              <Button
                className='pointer-coarse:h-11'
                onClick={() => {
                  report('');
                  add(true);
                }}
              >
                <HugeiconsIcon icon={Add01Icon} />
                New Project
              </Button>
              <Button variant='outline' aria-label='Refresh Projects' onClick={() => refresh((r) => r + 1)}>
                <HugeiconsIcon icon={RefreshIcon} />
              </Button>
            </div>
            <div className='grid min-w-0 gap-1'>
              {!projects && !error && <Spinner aria-label='Loading Projects' />}
              {projects?.items.map((p) => (
                <Button
                  key={p.id}
                  className='h-11 min-w-0 justify-start px-2'
                  variant='ghost'
                  onClick={() => pick(p.id)}
                >
                  <HugeiconsIcon icon={Folder01Icon} />
                  <span className='truncate'>{p.name}</span>
                </Button>
              ))}
              <Button
                className='h-11 min-w-0 justify-start border-t px-2 text-muted-foreground'
                variant='ghost'
                onClick={() => onFiles()}
              >
                <HugeiconsIcon icon={Folder01Icon} />
                Original Working Tree
              </Button>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
