// Clone Project (WVE-217): clone a git Project onto a connected Host that doesn't have a
// location for it yet, streaming progress and allowing cancellation before registering it.
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Folder01Icon, GitBranchIcon } from '@hugeicons/core-free-icons';
import { HugeiconsIcon } from '@hugeicons/react';
import type {
  AppController,
  CloneProjectProgress,
  CloneProjectProtocol,
  ClonedProject,
  HostSummary,
  ProjectSummary,
} from '@/app/app-controller';
import { knownDirectories } from '@/app/thread-list';
import { DirectoryPicker } from '@/components/directory-picker';
import { NativeSelect } from '@/components/fields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

/** What Clone Project opens for: the git Project, and an optional target Host to pre-select. */
export type CloneProjectTarget = { project: ProjectSummary; hostId?: string };

/** Connected Hosts that support `repos/clone` and don't already have a location for `project`. */
export function cloneableHosts(hosts: readonly HostSummary[], project: ProjectSummary): HostSummary[] {
  if (project.kind !== 'git' || !project.remote) return [];
  return hosts.filter(({ id, status, canClone }) =>
    status === 'connected' && canClone && !project.locations.some(({ hostId }) => hostId === id));
}

function repoLeafName(project: ProjectSummary): string {
  const fromRemote = project.remote?.trim().replace(/\/+$/, '').replace(/\.git$/, '').split('/').pop();
  if (fromRemote && fromRemote !== '.' && fromRemote !== '..') return fromRemote;
  const sanitized = project.name.trim().replace(/[^a-zA-Z0-9._-]+/g, '-');
  return sanitized && !/^\.+$/.test(sanitized) ? sanitized : 'repo';
}

function commonGitParent(hostId: string, projects: readonly ProjectSummary[]): string | undefined {
  const counts = new Map<string, number>();
  for (const project of projects) {
    if (project.kind !== 'git') continue;
    const location = project.locations.find((loc) => loc.hostId === hostId);
    if (!location) continue;
    const trimmed = location.path.replace(/\/+$/, '');
    const slash = trimmed.lastIndexOf('/');
    if (slash <= 0) continue;
    const parent = trimmed.slice(0, slash);
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  let best: [string, number] | undefined;
  for (const entry of counts) {
    if (!best || entry[1] > best[1] || (entry[1] === best[1] && entry[0] < best[0])) best = entry;
  }
  return best?.[0];
}

/**
 * Default clone destination on `host`, matching the Dispatcher's rule:
 * `[host] projects_root` -> common parent of existing git Projects on `host` -> `~/repos/<leaf>`.
 */
export function defaultClonePath(
  project: ProjectSummary,
  host: HostSummary | undefined,
  projects: readonly ProjectSummary[],
): string {
  const leaf = repoLeafName(project);
  if (host?.projectsRoot) return `${host.projectsRoot.replace(/\/+$/, '')}/${leaf}`;
  const parent = host ? commonGitParent(host.id, projects) : undefined;
  if (parent) return `${parent}/${leaf}`;
  return `~/repos/${leaf}`;
}

/** Preview of the clone URL derived from `remote` and `protocol`. */
export function derivedCloneUrl(remote: string | undefined, protocol: CloneProjectProtocol): string | undefined {
  if (!remote) return undefined;
  const trimmed = remote.trim().replace(/\.git$/, '');
  const slash = trimmed.indexOf('/');
  if (slash <= 0 || slash === trimmed.length - 1) return undefined;
  const host = trimmed.slice(0, slash);
  const path = trimmed.slice(slash + 1);
  return protocol === 'https' ? `https://${host}/${path}.git` : `git@${host}:${path}.git`;
}

export function CloneProjectDialog({ controller, target, onClose, onCloned }: {
  controller: AppController;
  target?: CloneProjectTarget;
  onClose(): void;
  onCloned?(cloned: ClonedProject): void;
}) {
  const { model, actions } = controller;
  const project = target?.project;
  const projects = model.projects ?? [];
  const hosts = project ? cloneableHosts(model.hosts, project) : [];
  const [hostId, setHostId] = useState('');
  const [path, setPath] = useState('');
  const [editedPath, setEditedPath] = useState(false);
  const [protocol, setProtocol] = useState<CloneProjectProtocol>('ssh');
  const [view, setView] = useState<'form' | 'directory'>('form');
  const [cloning, setCloning] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [progress, setProgress] = useState<CloneProjectProgress>();
  const [error, setError] = useState<string>();
  const activeCloneId = useRef<string | undefined>(undefined);
  const host = hosts.find(({ id }) => id === hostId);

  useEffect(() => {
    if (!target) return;
    const chosen = hosts.find(({ id }) => id === target.hostId) ?? hosts[0];
    setHostId(chosen?.id ?? '');
    setPath(defaultClonePath(target.project, chosen, projects));
    setEditedPath(false);
    setProtocol(target.project.gitCredential ? 'https' : 'ssh');
    setView('form');
    setCloning(false);
    setCancelling(false);
    setProgress(undefined);
    setError(undefined);
    activeCloneId.current = undefined;
    // Reset only when opened for a new target.
  }, [target]);

  useEffect(() => {
    if (!target || editedPath) return;
    setPath(defaultClonePath(target.project, host, projects));
  }, [hostId, host?.projectsRoot]);

  const cancel = async () => {
    if (cloning && activeCloneId.current) {
      setCancelling(true);
      await actions.cancelCloneProject?.(activeCloneId.current);
      return;
    }
    onClose();
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!project || !host || !actions.cloneProject) return;
    setError(undefined);
    setCloning(true);
    setCancelling(false);
    setProgress({ message: `Cloning ${project.name} onto ${host.name}…` });
    const cloneId = `app-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeCloneId.current = cloneId;
    try {
      const cloned = await actions.cloneProject({
        projectId: project.id,
        hostId: host.id,
        path: path.trim() || undefined,
        protocol,
        cloneId,
        onProgress: (update) => setProgress(update),
      });
      activeCloneId.current = undefined;
      onCloned?.(cloned);
      onClose();
    } catch (cause) {
      activeCloneId.current = undefined;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCloning(false);
      setCancelling(false);
    }
  };

  const url = derivedCloneUrl(project?.remote, protocol);
  const title = project ? `Clone ${project.name}` : 'Clone Project';

  return (
    <Dialog open={target !== undefined} onOpenChange={(open) => { if (!open && !cloning) onClose(); }}>
      <DialogContent className='w-[min(28rem,calc(100%-2rem))] max-w-none sm:max-w-md'>
        <DialogHeader>
          <DialogTitle>{view === 'directory' ? 'Choose a parent directory' : title}</DialogTitle>
          <DialogDescription className='sr-only'>Clone a git Project onto another Host and register its location.</DialogDescription>
        </DialogHeader>
        {view === 'directory' && project && host && (
          <DirectoryPicker
            list={(input) => actions.listDirectory({ hostId: host.id, ...input })}
            recent={knownDirectories(model.threads, host.id)}
            onChoose={(parent) => {
              setPath(`${parent.replace(/\/+$/, '')}/${repoLeafName(project)}`);
              setEditedPath(true);
              setView('form');
            }}
            onCancel={() => setView('form')}
          />
        )}
        <form aria-label={title} className={cn('grid gap-3', view !== 'form' && 'hidden')} onSubmit={submit}>
          {hosts.length === 0 && project && (
            <Alert>
              <AlertDescription>No connected Host that supports cloning is missing {project.name}.</AlertDescription>
            </Alert>
          )}
          {hosts.length > 0 && (
            <div className='grid gap-1.5'>
              <Label htmlFor='clone-project-host'>Host</Label>
              <NativeSelect id='clone-project-host' disabled={cloning || hosts.length === 1} value={hostId} onChange={(event) => {
                setHostId(event.target.value);
              }}>
                {hosts.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
              </NativeSelect>
            </div>
          )}
          {hosts.length > 0 && (
            <div className='grid gap-1.5'>
              <div className='flex items-center justify-between gap-2'>
                <Label htmlFor='clone-project-path'>Directory</Label>
                {host?.canBrowse && (
                  <Button type='button' variant='ghost' size='sm' className='h-6 px-2 text-xs text-muted-foreground'
                    disabled={cloning} onClick={() => setView('directory')}>
                    <HugeiconsIcon icon={Folder01Icon} strokeWidth={1.75} className='size-3.5' />
                    Browse…
                  </Button>
                )}
              </div>
              <Input id='clone-project-path' required disabled={cloning} autoComplete='off' autoCapitalize='off' autoCorrect='off'
                value={path} onChange={(event) => {
                  setPath(event.target.value);
                  setEditedPath(true);
                }} />
            </div>
          )}
          {hosts.length > 0 && (
            <div className='grid gap-1.5'>
              <Label htmlFor='clone-project-protocol'>Clone over</Label>
              <NativeSelect id='clone-project-protocol' disabled={cloning} value={protocol}
                onChange={(event) => setProtocol(event.target.value as CloneProjectProtocol)}>
                <option value='https'>HTTPS{project?.gitCredential ? ` (using ${project.gitCredential})` : ''}</option>
                <option value='ssh'>SSH</option>
              </NativeSelect>
              {url && <p className='truncate font-mono text-xs text-muted-foreground'>{url}</p>}
            </div>
          )}
          {cloning && progress && (
            <div role='status' className='grid gap-1.5 rounded-md border border-border bg-muted/40 px-3 py-2'>
              <div className='flex items-center justify-between gap-2 text-xs'>
                <span className='min-w-0 truncate'>{cancelling ? 'Cancelling…' : progress.message}</span>
                {progress.percent !== undefined && !cancelling && (
                  <span className='shrink-0 tabular-nums text-muted-foreground'>{progress.percent}%</span>
                )}
              </div>
              {progress.percent !== undefined && (
                <div className='h-1.5 w-full overflow-hidden rounded-full bg-muted'>
                  <div className='h-full bg-primary transition-[width] duration-150' style={{ width: `${progress.percent}%` }} />
                </div>
              )}
            </div>
          )}
          {error && <Alert variant='destructive'><AlertDescription className='whitespace-pre-wrap break-words'>{error}</AlertDescription></Alert>}
          <DialogFooter>
            <Button type='button' variant='ghost' disabled={cancelling} onClick={cancel}>
              {cancelling ? 'Cancelling…' : 'Cancel'}
            </Button>
            <Button type='submit' busy={cloning} disabled={!host || !path.trim()}>
              {!cloning && <HugeiconsIcon icon={GitBranchIcon} strokeWidth={2} />}
              {cloning ? 'Cloning…' : 'Clone'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
