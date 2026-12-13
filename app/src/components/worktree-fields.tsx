import { HugeiconsIcon } from '@hugeicons/react';
import { CloudDownloadIcon, Folder01Icon, GitBranchIcon, GitBranchPlusIcon } from '@hugeicons/core-free-icons';
import { PickerField } from '@/components/fields';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Spinner } from '@/components/ui/spinner';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { directoryName } from '@/lib/display-path';
import { baseLabel, worktreePreview } from '@/session/worktree';
import type { WorktreeChoice } from './use-worktree-choice';

function Pending({ children }: { children: React.ReactNode }) {
  return <p role='status' className='flex items-center gap-2 text-xs text-muted-foreground'><Spinner aria-hidden />{children}</p>;
}

function Failed({ text, retry }: { text: string; retry(): void }) {
  return (
    <div role='alert' className='grid min-w-0 justify-items-start gap-1'>
      <p className='wrap-anywhere text-destructive'>{text}</p>
      <Button type='button' variant='outline' onClick={retry}>Try again</Button>
    </div>
  );
}

/** Choosing a base, editing a name and switching modes are all draft operations. */
export function WorktreeFields({ worktree: w, open, limitedHost }: {
  worktree: WorktreeChoice;
  limitedHost?: string;
  open(view: 'base' | 'worktree'): void;
}) {
  const { repository, chosen, base, existingBranch } = w;
  if (w.loading) return <Pending>Reading worktrees…</Pending>;
  if (w.error) return <Failed text={w.error} retry={w.retry} />;
  if (!repository || !base) return null;
  const remote = w.fromRemote || w.missingOrigin;
  const knownDefault = w.page?.branches.find((ref) => ref.remote === 'origin' && ref.name === repository.defaultBranch);
  const target = w.target ?? { remote: 'origin', name: knownDefault?.name ?? 'HEAD' };
  const label = remote ? baseLabel(target) : baseLabel(base);
  const source = w.missingOrigin ? 'Unavailable' : remote ? (w.originDefault && knownDefault ? 'Last known' : 'Fetch on start') : base.remote ? 'Cached' : 'Local';
  const dirtyBase = !remote && !base.remote && !base.revision && repository.worktrees.some((tree) => tree.branch === base.name && tree.changes);
  const preview = worktreePreview(repository.repo, w.name);
  return (
    <Tabs value={w.making ? 'new' : 'local'} onValueChange={(value) => w.setNew(value === 'new')} className='min-w-0 gap-3'>
      <TabsList aria-label='Workspace' className='w-full group-data-horizontal/tabs:h-9 pointer-coarse:group-data-horizontal/tabs:h-12'>
        <TabsTrigger value='local'><HugeiconsIcon icon={Folder01Icon} strokeWidth={1.7} className='size-3.5' />Local</TabsTrigger>
        <TabsTrigger value='new'><HugeiconsIcon icon={GitBranchPlusIcon} strokeWidth={1.7} className='size-3.5' />New worktree</TabsTrigger>
      </TabsList>
      <TabsContent value='local' className='grid min-w-0 gap-1.5'>
        <Label htmlFor='new-session-worktree'>Worktree</Label>
        <PickerField id='new-session-worktree' icon={GitBranchIcon} title={existingBranch ?? chosen?.path} onOpen={() => open('worktree')}>
          {existingBranch
            ? <span className='truncate font-medium'>{existingBranch}</span>
            : chosen ? (
              <>
                <span className='min-w-0 truncate font-medium'>{chosen.branch ?? 'Detached HEAD'}</span>
                <span aria-hidden className='ml-auto max-w-[46%] truncate text-xs text-muted-foreground'>{directoryName(chosen.path)}</span>
                <span className='sr-only'>{chosen.path}</span>
              </>
            ) : <span className='font-medium'>{w.missingCheckout ? 'Choose a worktree' : 'This directory'}</span>}
        </PickerField>
        {w.missingCheckout && <p role='alert' className='text-destructive'>The checkout changed or was removed. Choose a worktree again.</p>}
        {existingBranch && <p className='text-muted-foreground'>Git will check out this branch in a separate worktree.</p>}
        {!existingBranch && chosen?.changes && <p className='text-muted-foreground'>This checkout has uncommitted changes.</p>}
      </TabsContent>
      <TabsContent value='new' className='grid min-w-0 gap-3'>
        {w.loadingBases ? <Pending>Reading branches…</Pending>
          : w.branchError ? <Failed text={w.branchError} retry={w.retryBases} /> : (
            <div className='grid min-w-0 gap-1.5'>
              <Label htmlFor='worktree-base'>Start from</Label>
              <PickerField id='worktree-base' icon={remote ? CloudDownloadIcon : GitBranchIcon} title={label} onOpen={() => open('base')}>
                <span className='min-w-0 truncate font-medium'>{label}</span>
                <span className='ml-auto shrink-0 text-xs text-muted-foreground'>{source}</span>
              </PickerField>
              {w.missingOrigin && <p role='alert' className='text-destructive'>{target.remote === 'origin' ? 'Origin' : target.remote} is unavailable. Choose a local or cached base.</p>}
              {limitedHost && !w.missingOrigin && (
                <p className='text-xs/relaxed wrap-anywhere text-muted-foreground'>
                  Using local commits. Update Weave on {limitedHost} to search branches and fetch from origin.
                </p>
              )}
              {dirtyBase && <p className='text-xs text-muted-foreground'>Uncommitted changes stay in the original checkout.</p>}
              {w.canFetch && (
                <Label className='flex min-h-6 cursor-pointer items-center gap-2 font-normal text-muted-foreground pointer-coarse:min-h-10'>
                  <Checkbox checked={remote} onCheckedChange={w.setFromOrigin} />
                  {w.originDefault ? 'Fetch origin’s current default on start' : target.name !== base.name
                    ? `Fetch ${baseLabel(target)} on start` : `Fetch latest from ${target.remote} on start`}
                </Label>
              )}
            </div>
          )}
        <div className='grid min-w-0 gap-1.5'>
          <Label htmlFor='worktree-branch'>New branch<span className='ml-auto text-xs font-normal text-muted-foreground'>{w.branch.trim() ? '' : 'Automatic'}</span></Label>
          <Input id='worktree-branch' value={w.branch} onChange={(event) => w.setBranch(event.target.value)} aria-label='New branch'
            className='h-9 min-w-0 rounded-lg px-2.5 font-mono md:text-xs/relaxed pointer-coarse:h-11'
            autoComplete='off' autoCapitalize='off' autoCorrect='off' spellCheck={false} placeholder={w.automatic}
            aria-invalid={!!w.problem} aria-describedby='worktree-location' />
          <p id='worktree-location' title={preview} className={w.problem ? 'wrap-anywhere text-destructive' : 'wrap-anywhere text-muted-foreground'}>
            {w.problem ?? `Folder · ${directoryName(preview)}`}
          </p>
        </div>
      </TabsContent>
    </Tabs>
  );
}
