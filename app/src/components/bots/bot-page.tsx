// A Bot's settings, schedules and threads (WVE-178, WVE-276). Both the person here and the
// Bot through its tools can manage its schedules. Wake-ups are always the Bot's own.
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { BubbleChatIcon, Folder01Icon, LaptopIcon } from '@hugeicons/core-free-icons';
import type { AppController, BotChange, BotSummary, ThreadSummary } from '@/app/app-controller';
import { threadKey } from '@/app/app-controller';
import { runCommand } from '@/app/commands';
import { BotAvatar, BotAvatarPicker } from '@/components/bots/bot-avatar';
import { BotStateIndicator } from '@/components/bots/bot-list';
import { BotSchedules } from '@/components/bots/bot-schedules';
import { ThreadReader } from '@/components/bots/thread-reader';
import { NativeSelect } from '@/components/fields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';
import type { PermissionPolicy } from '@/host/protocol';
import { botRowState, botStateLabel, durationLabel, earlierThreads, groupStarted, startedByBot } from '@/session/bots';

const describe = (error: unknown) => error instanceof Error ? error.message : String(error);
const HOUR = 3_600_000;

/** What a permission policy does, as the person reads it. */
export function policyLabel(policy: PermissionPolicy): string {
  const approved = policy.approve ?? [];
  const kinds = approved.map((kind) => kind.replace('_', ' '));
  const listed = kinds.length <= 1 ? kinds.join('') : `${kinds.slice(0, -1).join(', ')} and ${kinds.at(-1)}`;
  if (policy.otherwise === 'wait') {
    const automatic = listed ? `Approves ${listed} without asking. ` : '';
    return `${automatic}Waits up to 30 minutes for you, even if you disconnect. Unanswered requests are denied or dismissed.`;
  }
  if (!listed) return policy.otherwise === 'reject' ? 'Rejects all permission requests.' : 'Asks you to approve each request.';
  const rest = policy.otherwise === 'reject' ? 'rejects the rest' : 'asks you about the rest';
  return `Approves ${listed} without asking, and ${rest}.`;
}

const dayLabel = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
const dateLabel = (at: number) => new Date(at).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** A heading and what's under it, on the page. */
function Part({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className='grid gap-2 border-t border-border px-4 py-3'>
      <div className='flex items-center gap-2'>
        <h3 className='text-xs font-semibold'>{title}</h3>
        <span className='ml-auto'>{action}</span>
      </div>
      {children}
    </section>
  );
}

/** One of its facts: a name and what it is. */
function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className='grid grid-cols-[5rem_minmax(0,1fr)] items-baseline gap-2'>
      <dt className='text-muted-foreground'>{name}</dt>
      <dd className='min-w-0 wrap-anywhere'>{children}</dd>
    </div>
  );
}

const tab = 'dark:data-active:bg-background dark:data-active:border-border data-active:shadow-sm';
const panel = 'min-h-0 overflow-y-auto overscroll-contain';
const row = 'flex w-full min-w-0 items-center pointer-coarse:min-h-11 gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-muted focus-visible:bg-muted outline-none';

/** What it is, and what can be changed of it: its name, mode, daily new thread and how long a request may wait. */
function Settings({ controller, bot }: { controller: AppController; bot: BotSummary }) {
  const { model, actions } = controller;
  const [name, setName] = useState(bot.name);
  const [mode, setMode] = useState(bot.mode ?? '');
  const [daily, setDaily] = useState(bot.newThreadAt ?? '');
  const [zone, setZone] = useState(bot.zone);
  const [hours, setHours] = useState(String(bot.pauseAfter / HOUR));
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  // What the Dispatcher says it is now, as another device or the Bot changes it.
  useEffect(() => {
    setName(bot.name);
    setMode(bot.mode ?? '');
    setDaily(bot.newThreadAt ?? '');
    setZone(bot.zone);
    setHours(String(bot.pauseAfter / HOUR));
  }, [bot.id, bot.name, bot.mode, bot.newThreadAt, bot.zone, bot.pauseAfter]);
  // The modes its agent offers, as its current thread lists them, when that's open here.
  const thread = bot.thread ? model.open?.[threadKey(bot.hostId, bot.thread)] : undefined;
  const modes = thread?.transcript.availableModes ?? [];
  const pauseAfter = Math.round(Number(hours) * HOUR);
  const change: BotChange = {
    ...(name.trim() && name.trim() !== bot.name ? { name: name.trim() } : {}),
    ...(mode.trim() !== (bot.mode ?? '') ? { mode: mode.trim() || null } : {}),
    ...(daily !== (bot.newThreadAt ?? '') ? { newThreadAt: daily || null } : {}),
    ...(zone.trim() && zone.trim() !== bot.zone ? { zone: zone.trim() } : {}),
    ...(Number.isFinite(pauseAfter) && pauseAfter > 0 && pauseAfter !== bot.pauseAfter ? { pauseAfter } : {}),
  };
  const changed = Object.keys(change).length > 0;
  const valid = !!name.trim() && !!zone.trim() && pauseAfter > 0;
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!actions.updateBot || !changed || !valid || saving) return;
    setError(undefined);
    setSaving(true);
    setSaved(false);
    try {
      await actions.updateBot(bot.id, change);
      setSaved(true);
    } catch (cause) {
      setError(describe(cause));
    } finally {
      setSaving(false);
    }
  };
  const field = 'grid min-w-0 gap-1.5';
  const control = 'h-9 pointer-coarse:h-11';
  return (
    <form aria-label='Settings' className='grid gap-3' onSubmit={save}>
      <div className={field}>
        <Label htmlFor='bot-name'>Name</Label>
        <Input className={control} id='bot-name' required autoComplete='off' maxLength={80} value={name} onChange={(event) => setName(event.target.value)} />
      </div>
      <div className={field}>
        <Label htmlFor='bot-mode'>Mode of new threads</Label>
        {modes.length > 0
          ? (
            <NativeSelect id='bot-mode' value={mode} onChange={(event) => setMode(event.target.value)}
              className={control}>
              <option value=''>The agent's own</option>
              {modes.map(({ id, name: modeName }) => <option key={id} value={id}>{modeName}</option>)}
              {mode && !modes.some(({ id }) => id === mode) && <option value={mode}>{mode}</option>}
            </NativeSelect>
          )
          : <Input className={control} id='bot-mode' autoComplete='off' autoCapitalize='off' placeholder="The agent's own" value={mode} onChange={(event) => setMode(event.target.value)} />}
      </div>
      <div className='grid grid-cols-1 gap-3 sm:grid-cols-2'>
        <div className={field}>
          <Label htmlFor='bot-daily'>New thread daily at</Label>
          <div className='flex items-center gap-1'>
            <Input className={control} id='bot-daily' type='time' value={daily} onChange={(event) => setDaily(event.target.value)} />
            {daily && <Button type='button' size='sm' className='pointer-coarse:min-h-11' variant='ghost' onClick={() => setDaily('')}>Clear</Button>}
          </div>
        </div>
        <div className={field}>
          <Label htmlFor='bot-zone'>Time zone</Label>
          <Input className={control} id='bot-zone' required autoComplete='off' autoCapitalize='off' value={zone} onChange={(event) => setZone(event.target.value)} />
        </div>
      </div>
      <p className='-mt-1.5 text-xs text-muted-foreground'>
        {daily ? `At ${daily}, ${bot.name} saves its notes and starts a new thread if the current one has been used.` : 'A new thread starts when you ask for one.'}
      </p>
      <div className={field}>
        <Label htmlFor='bot-pause'>Pause schedules after an unanswered request (hours)</Label>
        <Input className={control} id='bot-pause' required type='number' inputMode='decimal' min={0.25} step={0.25} value={hours} onChange={(event) => setHours(event.target.value)} />
        {pauseAfter !== bot.pauseAfter && <p className='text-xs text-muted-foreground'>Currently {durationLabel(bot.pauseAfter)}.</p>}
      </div>
      <div className={field}>
        <span className='text-xs font-medium'>Permissions</span>
        <p className='text-xs text-muted-foreground'>{policyLabel(bot.policy)} Change this with <code>weave bots</code>.</p>
      </div>
      {error && <Alert variant='destructive'><AlertDescription>{error}</AlertDescription></Alert>}
      <div className='flex items-center gap-2'>
        <Button type='submit' className='pointer-coarse:min-h-11' busy={saving} disabled={!actions.updateBot || !changed || !valid}>{saving ? 'Saving…' : 'Save'}</Button>
        {saved && !changed && <span role='status' className='text-xs text-muted-foreground'>Saved. New threads start this way.</span>}
      </div>
    </form>
  );
}

/** A thread's row: its title, and what it's doing or when it was. */
function ThreadRow({ thread, detail, onOpen }: { thread?: ThreadSummary; detail: string; onOpen(): void }) {
  return (
    <button type='button' className={row} onClick={onOpen}>
      <HugeiconsIcon icon={BubbleChatIcon} strokeWidth={2} className='size-3.5 shrink-0 text-icon-muted' aria-hidden />
      <span className='min-w-0 flex-1 truncate'>{thread?.title || 'Untitled thread'}</span>
      <span className='shrink-0 text-xs text-muted-foreground'>{detail}</span>
    </button>
  );
}

export function BotPage({ controller, bot, open, onOpenChange, phone = false, onOpenThread, onBringIn, onRemoved }: {
  controller: AppController;
  bot?: BotSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
  phone?: boolean;
  onOpenThread(key: string): void;
  /** Gives a thread the Bot started elsewhere a Block in its directory's Session, and opens it. */
  onBringIn(thread: ThreadSummary): void;
  /** The Bot was removed. */
  onRemoved(bot: BotSummary): void;
}) {
  const { model, actions } = controller;
  const [reading, setReading] = useState<{ key: string; title: string; description: string }>();
  const [confirm, setConfirm] = useState<'newThread' | 'remove'>();
  const [error, setError] = useState<string>();
  const [picking, setPicking] = useState(false);
  const askInChat = useRef(false);
  useEffect(() => {
    if (!open) return;
    setError(undefined);
    setPicking(false);
    setConfirm(undefined);
    askInChat.current = false;
  }, [open, bot?.id]);
  const started = useMemo(() => bot ? groupStarted(startedByBot(bot, model.threads), model.projects, model.hosts) : undefined, [bot, model.threads, model.projects, model.hosts]);
  if (!bot) return null;
  const state = botRowState(bot, model.unread);
  const agent = model.agents[bot.hostId]?.find(({ id }) => id === bot.agentId)?.name ?? bot.agentId;
  const earlier = earlierThreads(bot);
  const canPick = Boolean(model.canSetBotAvatars && actions.updateBot);
  const listed = (threadId: string) => model.threads.find(({ key }) => key === threadKey(bot.hostId, threadId));
  // The Bot may be open with a terminal filling its tab. Reveal the conversation
  // before the sheet closes and gives the keyboard back to the composer.
  const showChat = (ask: boolean) => {
    askInChat.current = ask;
    if (bot.thread) onOpenThread(threadKey(bot.hostId, bot.thread));
    onOpenChange(false);
  };
  const run = async (what: () => Promise<void> | undefined) => {
    setError(undefined);
    try {
      await what();
    } catch (cause) {
      setError(describe(cause));
    }
  };
  const startedCount = (started?.projects.reduce((sum, { threads }) => sum + threads.length, 0) ?? 0) + (started?.hosts.reduce((sum, { threads }) => sum + threads.length, 0) ?? 0);
  const activity = (thread: ThreadSummary) => thread.state === 'closed' ? 'closed' : thread.activity === 'waiting' ? 'waiting on you' : thread.activity === 'running' ? 'running' : thread.agentName;

  return (
    <>
      <Sheet open={open} onOpenChange={onOpenChange} onOpenChangeComplete={(next) => {
        if (!next && askInChat.current) {
          askInChat.current = false;
          runCommand('composer.focus');
        }
      }}>
        {/* Nothing typed into until the person picks a field: a phone's keyboard stays down. */}
        <SheetContent side={phone ? 'bottom' : 'right'} data-slot='bot-page' initialFocus={false}
          className={cn('gap-0 overflow-hidden pb-[env(safe-area-inset-bottom)] data-nested-dialog-open:brightness-40', phone
            ? 'rounded-t-2xl data-[side=bottom]:bottom-[calc(100dvh-var(--app-height))] data-[side=bottom]:h-[min(44rem,calc(var(--app-height)-env(safe-area-inset-top)-1rem))]'
            : 'data-[side=right]:h-(--app-height) data-[side=right]:w-full data-[side=right]:sm:max-w-md')}>
          <SheetHeader className='shrink-0 px-4 py-4'>
            <div className='flex items-center gap-3 pr-8'>
              {canPick
                ? (
                  <button type='button' aria-label={`Change ${bot.name}'s avatar`} title='Change its avatar' aria-expanded={picking}
                    className='shrink-0 rounded-full outline-none hover:opacity-85 focus-visible:ring-2 focus-visible:ring-ring/60'
                    onClick={() => setPicking(!picking)}>
                    <BotAvatar bot={bot} size='lg' className='border-border bg-muted text-foreground/80' />
                  </button>
                )
                : <BotAvatar bot={bot} size='lg' className='border-border bg-muted text-foreground/80' />}
              <div className='grid min-w-0 gap-1'>
                <SheetTitle className='flex items-center gap-2 text-base'>
                  <span className='min-w-0 truncate'>{bot.name}</span>
                  <BotStateIndicator state={state} />
                </SheetTitle>
                <SheetDescription className='truncate'>{agent} · {bot.startingThread ? 'starting a new thread' : botStateLabel[state]}</SheetDescription>
              </div>
            </div>
          </SheetHeader>
          <div className='grid max-h-[40%] gap-2 overflow-y-auto px-4 not-empty:pb-3'>
            {canPick && picking && <BotAvatarPicker bot={bot} onChange={(change) => void run(() => actions.updateBot?.(bot.id, change))} />}
            {bot.paused && (
              <Alert className='border-warning/40'>
                <AlertDescription>Schedules are paused because {bot.paused}. Answer pending requests to resume them.</AlertDescription>
              </Alert>
            )}
            {error && <Alert variant='destructive'><AlertDescription>{error}</AlertDescription></Alert>}
          </div>
          <Tabs key={bot.id} defaultValue='settings' className='min-h-0 flex-1' onValueChange={() => setPicking(false)}>
            <TabsList aria-label='Bot details' className='mx-4 w-auto shrink-0 pointer-coarse:min-h-11'>
              <TabsTrigger className={tab} value='settings'>Settings</TabsTrigger>
              <TabsTrigger className={tab} value='schedules'>Schedules</TabsTrigger>
              <TabsTrigger className={tab} value='threads'>Threads</TabsTrigger>
            </TabsList>
            {/* Keep a draft when checking a schedule or a previous thread. */}
            <TabsContent value='settings' keepMounted className={panel}>
              <div className='px-4 py-3'>
                <dl className='grid gap-1.5'>
                  <Fact name='Host'>
                    <span className='inline-flex max-w-full items-center gap-1'>
                      <HugeiconsIcon icon={LaptopIcon} strokeWidth={2} className='size-3.5 shrink-0 text-peach' aria-hidden />
                      <span className='truncate'>{bot.hostName}</span>
                      <span className={cn('shrink-0 text-xs', bot.connected ? 'text-muted-foreground' : 'text-warning')}>· {bot.connected ? 'connected' : 'away'}</span>
                    </span>
                  </Fact>
                  <Fact name='Home'>
                    <span className='inline-flex max-w-full min-w-0 items-center gap-1' title={bot.home}>
                      <HugeiconsIcon icon={Folder01Icon} strokeWidth={2} className='size-3.5 shrink-0 text-icon-muted' aria-hidden />
                      <span className='truncate font-mono text-xs'>{bot.home}</span>
                    </span>
                  </Fact>
                  {bot.createdBy && <Fact name='Made by'>{bot.createdByName ?? 'a Bot that has since been removed'}</Fact>}
                  <Fact name='Since'>{dateLabel(bot.createdAt)}</Fact>
                </dl>
              </div>
              <div className='border-t border-border px-4 py-4'>
                <Settings controller={controller} bot={bot} />
              </div>
              <div className='flex items-center justify-between gap-3 border-t border-border px-4 py-4'>
                <p className='text-xs text-muted-foreground'>Remove this Bot and its schedules</p>
                <Button size='sm' className='pointer-coarse:min-h-11' variant='destructive' disabled={!actions.removeBot} onClick={() => setConfirm('remove')}>Remove</Button>
              </div>
            </TabsContent>
            <TabsContent value='schedules' className={panel}>
              <BotSchedules controller={controller} bot={bot} onAsk={() => showChat(true)} onRead={(threadId, description) => {
                if (threadId === bot.thread) showChat(false);
                else setReading({ key: threadKey(bot.hostId, threadId), title: listed(threadId)?.title || bot.name, description });
              }} />
            </TabsContent>
            <TabsContent value='threads' className={panel}>
              <div className='flex items-center justify-between gap-3 px-4 py-3'>
                <p className='text-muted-foreground'>{bot.thread ? 'Start fresh and keep this thread for reference.' : 'Send a message to start the first thread.'}</p>
                <Button className='pointer-coarse:min-h-11' variant='outline' disabled={!bot.thread || bot.startingThread || !actions.newBotThread}
                  onClick={() => setConfirm('newThread')}>New thread</Button>
              </div>
              <Part title='Earlier threads'>
                {earlier.length === 0
                  ? <p className='text-muted-foreground'>{bot.thread ? 'This Bot is still on its first thread.' : 'None yet.'}</p>
                  : (
                    <div className='grid gap-0.5'>
                      {earlier.map(({ threadId, startedAt, endedAt }) => {
                        const thread = listed(threadId);
                        return (
                          <ThreadRow key={threadId} thread={thread} detail={dayLabel(startedAt) === dayLabel(endedAt) ? dayLabel(endedAt) : `${dayLabel(startedAt)} – ${dayLabel(endedAt)}`}
                            onOpen={() => setReading({
                              key: threadKey(bot.hostId, threadId),
                              title: thread?.title || `${bot.name}'s thread of ${dateLabel(startedAt)}`,
                              description: `${bot.name}'s thread from ${dateLabel(startedAt)} to ${dateLabel(endedAt)}, to read: a newer one took over from it.`,
                            })} />
                        );
                      })}
                    </div>
                  )}
              </Part>
              <Part title='Started elsewhere'>
                {startedCount === 0 && <p className='text-muted-foreground'>Threads {bot.name} starts in your Projects show here.</p>}
                {started?.projects.map(({ project, threads }) => (
                  <div key={project.id} role='group' aria-label={project.name} className='grid gap-0.5'>
                    <p className='px-2 text-xs font-medium text-muted-foreground'>{project.name}</p>
                    {threads.map((thread) => <ThreadRow key={thread.key} thread={thread} detail={activity(thread)} onOpen={() => onBringIn(thread)} />)}
                  </div>
                ))}
                {started?.hosts.map(({ hostId, host, threads }) => (
                  <div key={hostId} role='group' aria-label={host?.name ?? hostId} className='grid gap-0.5'>
                    <p className='px-2 text-xs font-medium text-muted-foreground'>{host?.name ?? 'Another Host'}</p>
                    {threads.map((thread) => <ThreadRow key={thread.key} thread={thread} detail={activity(thread)} onOpen={() => onBringIn(thread)} />)}
                  </div>
                ))}
              </Part>
            </TabsContent>
          </Tabs>
        </SheetContent>
      </Sheet>
      <ThreadReader controller={controller} threadKey={reading?.key} title={reading?.title ?? ''} description={reading?.description} onClose={() => setReading(undefined)} />
      <AlertDialog open={confirm !== undefined} onOpenChange={(next) => { if (!next) setConfirm(undefined); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{confirm === 'remove' ? `Remove ${bot.name}?` : `Start a new thread for ${bot.name}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {confirm === 'remove'
                ? `The Dispatcher forgets ${bot.name}, its schedules and its wake-ups. Its home and its threads stay on ${bot.hostName}, and its Session is listed under ${bot.hostName} like any other.`
                : `Once its thread is idle, ${bot.name} saves what's worth keeping to its home and notes the thread, then a new thread takes over. Messages sent meanwhile wait for the new one.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{confirm === 'remove' ? 'Keep it' : 'Not now'}</AlertDialogCancel>
            <AlertDialogAction variant={confirm === 'remove' ? 'destructive' : 'default'} onClick={() => {
              const what = confirm;
              setConfirm(undefined);
              if (what === 'remove') {
                void run(async () => {
                  await actions.removeBot?.(bot.id);
                  onRemoved(bot);
                });
              } else {
                void run(() => actions.newBotThread?.(bot.id));
              }
            }}>{confirm === 'remove' ? 'Remove' : 'Start a new thread'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
