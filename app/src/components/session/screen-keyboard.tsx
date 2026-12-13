// A touch keyboard can only type into an editable field. Keep its draft local until Type,
// and never turn a typing gesture into a Return in the remote app.
import { useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown02Icon, ArrowLeft02Icon, ArrowRight02Icon, ArrowTurnBackwardIcon, ArrowUp02Icon, Cancel01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MAX_TEXT, type ScreenInputMessage } from '@/screen/input';

const keys = [
  { code: 'Escape', label: 'Esc', text: 'Esc' },
  { code: 'Tab', label: 'Tab', text: 'Tab' },
  { code: 'ArrowLeft', label: 'Left Arrow', icon: ArrowLeft02Icon },
  { code: 'ArrowUp', label: 'Up Arrow', icon: ArrowUp02Icon },
  { code: 'ArrowDown', label: 'Down Arrow', icon: ArrowDown02Icon },
  { code: 'ArrowRight', label: 'Right Arrow', icon: ArrowRight02Icon },
  { code: 'Backspace', label: 'Backspace', text: '⌫' },
] as const;

export function ScreenKeyboard({ send, close, ready }: {
  ready: boolean;
  send(message: ScreenInputMessage): void;
  close(): void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  // A navigation key could change where an unsent draft goes. While editing,
  // only the local keyboard acts on the draft. Never queue a key for later.
  const canPress = ready && !draft;
  const press = (code: string) => {
    if (!canPress) return;
    send({ key: { action: 'press', code } });
    field.current?.focus({ preventScroll: true });
  };

  return (
    <form className='flex min-w-0 shrink-0 flex-col gap-1 border-b bg-background p-1.5 @min-[40rem]/screen:flex-row @min-[40rem]/screen:items-center' aria-label='Screen keyboard'
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || !draft) return;
        send({ text: { text: draft } });
        setDraft('');
        field.current?.focus({ preventScroll: true });
      }}>
      <div className='flex min-w-0 flex-1 items-center gap-1'>
        <Input autoFocus ref={field} aria-label='Text to type on the Mac' placeholder='Type on the Mac…' autoComplete='off'
          autoCorrect='off' autoCapitalize='off' spellCheck={false} maxLength={MAX_TEXT} enterKeyHint='send'
          className='h-8 min-w-0 flex-1 text-base md:text-sm' value={draft} onChange={(event) => setDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
          }} />
        <Button type='submit' disabled={!ready || !draft} className='h-8 px-3 pointer-coarse:h-9'>Type</Button>
        <Button type='button' size='icon-lg' variant='outline' aria-label='Press Return on the Mac' title='Press Return on the Mac'
          disabled={!canPress} onClick={() => press('Enter')}>
          <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.8} />
        </Button>
        <Button type='button' size='icon-lg' variant='ghost' aria-label='Hide keyboard' onClick={close}>
          <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
        </Button>
      </div>
      <div role='group' aria-label='Mac keys' className='grid min-w-0 grid-cols-7 gap-0.5 @min-[40rem]/screen:w-80'>
        {keys.map((key) => (
          <Button key={key.code} type='button' variant='ghost' size='lg' className='min-w-0 bg-muted/60 px-0 pointer-coarse:h-11'
            disabled={!canPress} aria-label={`Press ${key.label} on the Mac`} title={`Press ${key.label} on the Mac`} onClick={() => press(key.code)}>
            {'icon' in key ? <HugeiconsIcon icon={key.icon} strokeWidth={1.8} /> : key.code === 'Backspace' ? <span className='text-base'>{key.text}</span> : key.text}
          </Button>
        ))}
      </div>
    </form>
  );
}
