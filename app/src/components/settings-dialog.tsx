import { useState } from 'react';
import type { AppController } from '@/app/app-controller';
import { agUIEnabled, saveInteraction } from '@/host/interaction';
import { ConnectionSettings } from './connection-settings';
import { NotificationSettings } from './notification-settings';
import { type Appearance, type Theme, appearance, saveAppearance, themes } from '@/app/appearance';
import { COMMANDS, COMMAND_GROUPS, keysLabel } from '@/app/commands';
import type { QuickMenuPreference } from '@/app/use-quick-menu';
import type { PushPreference } from '@/mac/push';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import { worktreeSettings, saveWorktreeSettings } from '@/session/worktree';

const settings = [
  { key: 'largeText', title: 'Larger text', hint: 'Increase message and composer text.' },
  { key: 'wide', title: 'Wide conversations', hint: 'Use the full width of each thread.' },
  { key: 'wrapCode', title: 'Wrap code in replies', hint: 'Fit long lines to the width of the conversation.' },
  { key: 'compact', title: 'Compact sidebar', hint: 'Hide Bot previews and fit more rows.' },
] as const;

function RequestAlerts({ push }: { push: PushPreference }) {
  const hints = {
    available: 'Enable alerts on this device. Request details stay in Weave.',
    registered: 'Notifications allowed. Change this in Settings → Notifications → Weave.',
    denied: 'To get alerts, allow notifications in Settings → Notifications → Weave.',
    failed: 'Weave couldn’t register for notifications. Check your connection and try again.',
  };
  return (
    <div className='flex items-center justify-between gap-4 py-3'>
      <div className='flex flex-col gap-1'>
        <span className='text-sm font-medium'>Request alerts</span>
        <span className='text-xs/relaxed text-muted-foreground' role='status'>{hints[push.status]}</span>
      </div>
      {(push.status === 'available' || push.status === 'failed') && (
        <Button variant='outline' onClick={push.enable}>{push.status === 'failed' ? 'Retry' : 'Enable'}</Button>
      )}
    </div>
  );
}

function InteractionPreference() {
  const [enabled, setEnabled] = useState(agUIEnabled);
  const [saved, setSaved] = useState(true);
  return (
    <div className='border-b pb-3 mb-3'>
      <Label className='flex cursor-pointer items-center justify-between gap-4 font-normal'>
        <span className='grid min-w-0 gap-1'>
          <span className='text-sm font-medium'>AG-UI for Threads</span>
          <span className='text-xs/relaxed text-muted-foreground'>
            Applies when you next open a Thread on this device. Turn off to use the native view. Both share the same history.
          </span>
        </span>
        <Checkbox aria-label='AG-UI for Threads' checked={enabled} onCheckedChange={(value) => {
          const ok = saveInteraction(value === true);
          if (ok) setEnabled(value === true);
          setSaved(ok);
        }} />
      </Label>
      {!saved && <p role='alert' className='text-xs text-destructive'>Couldn’t save this preference on this device.</p>}
    </div>
  );
}

function Preferences({ quickMenu }: { quickMenu?: QuickMenuPreference }) {
  const [current, setCurrent] = useState(appearance);
  const change = (update: Partial<Appearance>) => {
    const next = { ...current, ...update };
    saveAppearance(next);
    setCurrent(next);
  };
  return (
    <div className='flex flex-col gap-5'>
      <RadioGroup aria-label='Theme' className='grid grid-cols-4 gap-2' value={current.theme}
        onValueChange={(value) => change({ theme: value as Theme })}>
        {themes.map((theme) => (
          <Label key={theme} className='min-w-0 cursor-pointer flex-col gap-2 rounded-lg text-xs font-normal'>
            <span aria-hidden className={cn('theme-sample relative flex h-16 w-full overflow-hidden rounded-lg border',
              current.theme === theme && 'ring-2 ring-primary ring-offset-2 ring-offset-popover')} data-sample={theme}>
              <span className='w-[28%] bg-(--sample-sidebar)' />
              <span className='flex flex-1 flex-col gap-1 p-2'>
                <span className='h-1.5 w-3/5 rounded bg-(--sample-ink)' />
                <span className='h-1 w-full rounded bg-(--sample-ink) opacity-40' />
                <span className='mt-auto h-2.5 w-4/5 self-end rounded bg-(--sample-accent)' />
              </span>
            </span>
            <span className='flex items-center gap-1.5 capitalize'><RadioGroupItem value={theme} className='size-3.5' />{theme}</span>
          </Label>
        ))}
      </RadioGroup>
      <div className='divide-y border-t'>
        {settings.map(({ key, title, hint }) => (
          <Label key={key} className='flex cursor-pointer items-center justify-between gap-4 py-3 font-normal'>
            <span className='flex flex-col gap-1'>
              <span className='text-sm font-medium'>{title}</span>
              <span className='text-xs/relaxed text-muted-foreground'>{hint}</span>
            </span>
            <Checkbox checked={current[key]} onCheckedChange={(checked) => change({ [key]: checked })} />
          </Label>
        ))}
        {quickMenu && (
          <Label className='flex cursor-pointer items-center justify-between gap-4 py-3 font-normal'>
            <span className='flex flex-col gap-1'>
              <span className='text-sm font-medium'>Show Weave in the menu bar</span>
              <span className='text-xs/relaxed text-muted-foreground'>Open search and see how many requests need you from any Mac app.</span>
              {quickMenu.failed && <span className='text-xs text-destructive' role='alert'>Couldn’t update the menu bar. Toggle this setting to try again.</span>}
            </span>
            <Checkbox checked={quickMenu.enabled} onCheckedChange={(checked) => quickMenu.setEnabled(checked === true)} />
          </Label>
        )}
      </div>
    </div>
  );
}

function WorktreePreferences() {
  const [current, setCurrent] = useState(worktreeSettings);
  const [saved, setSaved] = useState(true);
  const options = [
    { key: 'useWorktree', title: 'Open New Session in worktree mode', hint: 'For Git repositories, start on a separate branch by default. You can still choose Local.' },
    { key: 'fromOrigin', title: 'Start from the latest origin branch', hint: 'On supported Hosts, fetch the base when you start a new worktree. Turn this off to start from local commits.' },
  ] as const;
  return (
    <div className='divide-y'>
      {options.map(({ key, title, hint }) => (
        <Label key={key} className='flex cursor-pointer justify-between gap-4 py-4'>
          <span className='grid min-w-0 gap-1.5'>
            <span className='text-sm/relaxed font-medium'>{title}</span>
            <span className='text-xs/relaxed font-normal text-muted-foreground'>{hint}</span>
          </span>
          <Checkbox aria-label={title} checked={current[key]} onCheckedChange={(checked) => {
            const next = { ...current, [key]: checked };
            if (saveWorktreeSettings(next)) { setCurrent(next); setSaved(true); }
            else setSaved(false);
          }} />
        </Label>
      ))}
      {!saved && <p role='alert' className='pt-3 text-destructive'>Couldn’t save these preferences on this device.</p>}
    </div>
  );
}

function Shortcuts() {
  const [filter, setFilter] = useState('');
  const query = filter.trim().toLocaleLowerCase();
  const shortcuts = COMMANDS.flatMap((spec) => {
    const alias = spec.alias ? `>${spec.alias}` : '';
    const keys = spec.keys ? keysLabel(spec.keys) : '';
    if (!keys && !alias) return [];
    return `${spec.group} ${spec.title} ${keys} ${alias}`.toLocaleLowerCase().includes(query) ? [{ ...spec, keys, alias }] : [];
  });
  return (
    <div className='flex min-h-0 flex-col gap-2'>
      <Input type='search' aria-label='Search shortcuts' placeholder='Search shortcuts' value={filter} onChange={(event) => setFilter(event.target.value)} />
      {shortcuts.some(({ alias }) => alias) && <p className='text-xs text-muted-foreground'>Type a name beginning with &gt; in Search, then press Return.</p>}
      <div role='region' tabIndex={0} aria-label='Shortcuts' className='min-h-0 overflow-y-auto overscroll-contain rounded-md outline-ring focus-visible:outline-2'>
        {COMMAND_GROUPS.map((group) => {
          const shown = shortcuts.filter((command) => command.group === group);
          if (!shown.length) return null;
          return (
            <section key={group} className='mb-3'>
              <h3 className='py-2 text-xs font-medium text-muted-foreground'>{group}</h3>
              <dl className='divide-y'>
                {shown.map(({ id, title, keys, alias }) => (
                  <div key={id} className='flex items-center justify-between gap-2 py-1.5'>
                    <dt>{title}</dt>
                    <dd className='flex shrink-0 items-center gap-2'>
                      {alias && <code className='text-xs text-muted-foreground'>{alias}</code>}
                      {keys && <kbd className='rounded-md border bg-muted/50 px-1.5 py-0.5 font-sans text-xs'>{keys}</kbd>}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          );
        })}
        {!shortcuts.length && <p className='py-6 text-center text-muted-foreground'>No shortcut matches.</p>}
      </div>
    </div>
  );
}

export function SettingsDialog({ open, onOpenChange, quickMenu, push, controller }: {
  controller?: AppController;
  push?: PushPreference;
  open: boolean;
  onOpenChange(open: boolean): void;
  quickMenu?: QuickMenuPreference;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className='flex max-h-[min(37rem,calc(var(--app-height)-2rem))] flex-col gap-4 overflow-hidden rounded-2xl p-5 sm:max-w-lg'>
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
          <DialogDescription>Notification rules sync across devices. Other settings apply here.</DialogDescription>
        </DialogHeader>
        <Tabs defaultValue='appearance' className='min-h-0 gap-5'>
          <TabsList aria-label='Settings' className='w-full max-sm:grid max-sm:grid-cols-6 max-sm:group-data-horizontal/tabs:h-20 sm:pointer-coarse:group-data-horizontal/tabs:h-11'>
            <TabsTrigger value='appearance' className='col-span-2 min-w-0 px-1'>Appearance</TabsTrigger>
            <TabsTrigger value='worktrees' className='col-span-2 min-w-0 px-1'>Worktrees</TabsTrigger>
            <TabsTrigger value='shortcuts' className='col-span-2 min-w-0 px-1' aria-label='Keyboard shortcuts'>Shortcuts</TabsTrigger>
            <TabsTrigger value='notifications' className='col-span-3 min-w-0 px-1'>Notifications</TabsTrigger>
            <TabsTrigger value='connections' className='col-span-3 min-w-0 px-1'>Connections</TabsTrigger>
          </TabsList>
          <TabsContent value='appearance' className='-m-1 min-h-0 overflow-y-auto p-1'><Preferences quickMenu={quickMenu} /></TabsContent>
          <TabsContent value='connections' className='-m-1 min-h-0 overflow-y-auto p-1'>
            <InteractionPreference />
            <ConnectionSettings load={controller?.actions.listConnections} />
          </TabsContent>
          <TabsContent value='notifications' className='-m-1 min-h-0 overflow-y-auto p-1'>
            {push && <RequestAlerts push={push} />}
            <NotificationSettings controller={controller} />
          </TabsContent>
          <TabsContent value='worktrees' className='-m-1 min-h-0 overflow-y-auto p-1'><WorktreePreferences /></TabsContent>
          <TabsContent value='shortcuts' className='flex min-h-0 flex-col'><Shortcuts /></TabsContent>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
