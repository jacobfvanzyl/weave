import { useRef, useState, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowUpRight01Icon, Delete02Icon, Edit02Icon, Link01Icon } from '@hugeicons/core-free-icons';
import type { ProjectSummary } from '@/app/app-controller';
import { openExternal } from '@/app/external-links';
import type { ProjectLink, useProjectLinks } from '@/app/project-links';
import { useWorkspace } from '@/app/workspace';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export function ProjectLinksDialog({ project, store, onClose }: {
  project: ProjectSummary;
  store: ReturnType<typeof useProjectLinks>;
  onClose(): void;
}) {
  const { pins, togglePin } = useWorkspace();
  const [editing, setEditing] = useState<string>();
  const [confirm, setConfirm] = useState<string>();
  const [name, setName] = useState('');
  const [href, setHref] = useState('');
  const [error, setError] = useState<string>();
  const input = useRef<HTMLInputElement>(null);
  const items = store.links.filter(({ projectId }) => projectId === project.id);
  const edit = (item?: ProjectLink) => {
    setEditing(item?.id);
    setConfirm(undefined);
    setName(item?.name ?? '');
    setHref(item?.href ?? '');
    setError(undefined);
    input.current?.focus();
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    try {
      store.save(project.id, name, href, editing);
      edit();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const remove = (item: ProjectLink) => {
    try {
      store.remove(item.id);
      if (pins.has(`link:${item.id}`)) togglePin(`link:${item.id}`);
      if (editing === item.id) edit();
      setConfirm(undefined);
      setError(undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <Dialog open onOpenChange={(value) => { if (!value) onClose(); }}>
      <DialogContent className='max-h-[calc(var(--app-height)-2rem)] w-[min(27rem,calc(100%-1.25rem))] max-w-none overflow-y-auto sm:max-w-md'>
        <DialogHeader>
          <DialogTitle className='flex items-center gap-2'>
            <HugeiconsIcon icon={Link01Icon} strokeWidth={1.8} className='size-5 shrink-0 text-primary' />
            Project links
          </DialogTitle>
          <DialogDescription className='break-words'>Find links for <span className='font-medium text-foreground'>{project.name}</span> in Quick search on this device. Leave out passwords and access tokens.</DialogDescription>
        </DialogHeader>
        {items.length > 0 && (
          <ul className='max-h-56 min-w-0 divide-y overflow-y-auto rounded-xl border' aria-label='Saved links' aria-live='polite'>
            {items.map((item) => (
              <li key={item.id} className='flex min-w-0 flex-wrap items-center gap-x-0.5 p-1.5'>
                <a href={item.href} target='_blank' rel='noopener noreferrer'
                  onClick={(event) => { event.preventDefault(); void openExternal(item.href); }} title={item.href}
                  className='flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2 py-1 text-sm outline-ring hover:bg-muted focus-visible:outline-2'>
                  <span className='min-w-0'>
                    <span className='block truncate font-medium'>{item.name}</span>
                    <span className='block truncate text-xs text-muted-foreground'>{new URL(item.href).host}</span>
                  </span>
                  <HugeiconsIcon icon={ArrowUpRight01Icon} className='size-3.5 shrink-0 text-muted-foreground' strokeWidth={1.7} />
                </a>
                <Button variant='ghost' size='icon-lg' aria-label={`Edit ${item.name}`} onClick={() => edit(item)}>
                  <HugeiconsIcon icon={Edit02Icon} strokeWidth={1.8} />
                </Button>
                <Button variant='ghost' size='icon-lg' aria-label={`Remove ${item.name}`} onClick={() => setConfirm(item.id)}>
                  <HugeiconsIcon icon={Delete02Icon} strokeWidth={1.8} />
                </Button>
                {confirm === item.id && (
                  <div className='flex w-full flex-wrap items-center justify-end gap-1 pt-1'>
                    <Button variant='ghost' size='sm' onClick={() => setConfirm(undefined)}>Cancel</Button>
                    <Button variant='destructive' size='sm' onClick={() => remove(item)}>Remove link</Button>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
        <form className='grid min-w-0 gap-3' onSubmit={save}>
          <div className='grid min-w-0 gap-1.5'>
            <Label htmlFor='link-name'>Name</Label>
            <Input id='link-name' ref={input} autoComplete='off' placeholder='Issue tracker' required maxLength={80}
              value={name} onChange={(event) => setName(event.target.value)} />
          </div>
          <div className='grid min-w-0 gap-1.5'>
            <Label htmlFor='link-address'>Address</Label>
            <Input id='link-address' autoComplete='off' autoCapitalize='off' spellCheck={false} inputMode='url' maxLength={4096}
              placeholder='https://…' required value={href} onChange={(event) => setHref(event.target.value)} />
          </div>
          {error && <p role='alert' className='text-sm text-destructive'>{error}</p>}
          <DialogFooter>
            <Button type='button' variant='ghost' onClick={() => editing ? edit() : onClose()}>{editing ? 'Cancel edit' : 'Done'}</Button>
            <Button type='submit' disabled={!name.trim() || !href.trim()}>{editing ? 'Save changes' : 'Add link'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
