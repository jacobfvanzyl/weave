// New Bot (WVE-178): its name, what it's for, the Host its home is on and its agent. The
// Dispatcher makes its home there, a git repository whose `AGENTS.md` starts with the job;
// everything else is set on the Bot's page afterwards.
import { useEffect, useState, type FormEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { BotIcon } from '@hugeicons/core-free-icons';
import { softKeyboard } from '@/app/use-soft-keyboard';
import type { AppController, BotSummary } from '@/app/app-controller';
import { NativeSelect } from '@/components/fields';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';

export function NewBotDialog({ controller, open, onClose, onAdded }: {
  controller: AppController;
  open: boolean;
  onClose(): void;
  /** The Bot it added, to open. */
  onAdded(bot: BotSummary): void;
}) {
  const { model, actions } = controller;
  const connected = model.hosts.filter(({ status }) => status === 'connected');
  const [name, setName] = useState('');
  const [job, setJob] = useState('');
  const [hostId, setHostId] = useState('');
  const [agentId, setAgentId] = useState('');
  const [error, setError] = useState<string>();
  const [adding, setAdding] = useState(false);
  const agents = model.agents[hostId] ?? [];

  useEffect(() => {
    if (!open) return;
    const host = connected[0]?.id ?? '';
    setName('');
    setJob('');
    setHostId(host);
    setAgentId(model.agents[host]?.[0]?.id ?? '');
    setError(undefined);
    setAdding(false);
    // The choices start again each time it opens, not as the list changes.
  }, [open]);

  const online = connected.some(({ id }) => id === hostId);
  const available = agents.some(({ id }) => id === agentId);
  const ready = Boolean(name.trim() && online && available && actions.addBot && !adding);
  const add = async (event: FormEvent) => {
    event.preventDefault();
    if (!ready || !actions.addBot) return;
    setError(undefined);
    setAdding(true);
    try {
      const bot = await actions.addBot({ name: name.trim(), hostId, agentId, job });
      onAdded(bot);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setAdding(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !adding) onClose(); }}>
      <DialogContent initialFocus={softKeyboard() ? false : undefined} showCloseButton={!adding}
        className='flex max-h-[min(38rem,calc(var(--app-height)-2rem))] w-[min(28rem,calc(100%-1.5rem))] flex-col gap-0 overflow-hidden rounded-2xl p-0 sm:max-w-md'>
        <DialogHeader className='shrink-0 gap-1 px-5 pt-4 pb-3'>
          <DialogTitle className='flex items-center gap-2 text-base'>
            <HugeiconsIcon icon={BotIcon} strokeWidth={1.7} className='size-5 text-primary' />New Bot
          </DialogTitle>
          <DialogDescription className='[@media(max-height:480px)]:sr-only'>
            Your Bot gets its own Git repository on the Host you choose. Its instructions live there.
          </DialogDescription>
        </DialogHeader>
        <form aria-label='New Bot' className='flex min-h-0 flex-col' onSubmit={add}>
          <div className='min-h-0 overflow-y-auto overscroll-contain px-5 pt-1 pb-4'>
            <fieldset className='grid min-w-0 gap-4' disabled={adding}>
              <div className='grid min-w-0 gap-1.5'>
                <Label htmlFor='new-bot-name'>Name</Label>
                <Input id='new-bot-name' className='h-10 rounded-lg px-3 text-sm pointer-coarse:h-11' required autoComplete='off' maxLength={80}
                  placeholder='Build monitor' value={name} onChange={(event) => { setName(event.target.value); setError(undefined); }} />
              </div>
              <div className='grid min-w-0 gap-1.5'>
                <Label htmlFor='new-bot-job'>What is this Bot for?</Label>
                <Textarea id='new-bot-job' rows={3}
                  className='max-h-44 min-h-24 rounded-lg px-3 py-2.5 md:text-sm/relaxed [@media(max-height:480px)]:min-h-16'
                  placeholder='Check the nightly builds and tell me when one fails.'
                  value={job} onChange={(event) => setJob(event.target.value)} />
              </div>
              <div className='grid min-w-0 grid-cols-2 gap-3'>
                <div className='grid min-w-0 gap-1.5'>
                  <Label htmlFor='new-bot-host'>Host</Label>
                  <NativeSelect id='new-bot-host' className='h-10 truncate rounded-lg md:text-sm pointer-coarse:h-11' value={hostId} onChange={(event) => {
                    const host = event.target.value;
                    setHostId(host);
                    setAgentId(model.agents[host]?.[0]?.id ?? '');
                    setError(undefined);
                  }}>
                    {!online && <option value={hostId} disabled>Offline</option>}
                    {connected.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
                  </NativeSelect>
                </div>
                <div className='grid min-w-0 gap-1.5'>
                  <Label htmlFor='new-bot-agent'>Agent</Label>
                  <NativeSelect id='new-bot-agent' className='h-10 truncate rounded-lg md:text-sm pointer-coarse:h-11' value={agentId}
                    onChange={(event) => { setAgentId(event.target.value); setError(undefined); }}>
                    {!available && <option value={agentId} disabled>Choose…</option>}
                    {agents.map((agent) => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
                  </NativeSelect>
                </div>
              </div>
              {!online && <p role='status' className='text-xs text-warning'>The selected Host is offline. Choose a connected Host or try again later.</p>}
              {online && !agents.length && <p role='status' className='text-xs text-warning'>This Host has no available agents.</p>}
            </fieldset>
            {error && <Alert className='mt-3' variant='destructive'><AlertDescription>{error}</AlertDescription></Alert>}
          </div>
          <DialogFooter className='shrink-0 flex-row justify-end border-t px-4 py-3'>
            <Button type='button' size='lg' variant='ghost' disabled={adding} className='h-9 rounded-lg px-4 text-sm pointer-coarse:h-11' onClick={onClose}>Cancel</Button>
            <Button type='submit' size='lg' busy={adding} disabled={!ready} className='h-9 rounded-lg px-4 text-sm pointer-coarse:h-11'>{adding ? 'Adding…' : 'Add Bot'}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
