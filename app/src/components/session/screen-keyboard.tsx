// A touch keyboard can only type into an editable field. Keep its draft local until Type,
// and never turn a typing gesture into a Return in the remote app.
import { useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon, ArrowTurnBackwardIcon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MAX_TEXT, type ScreenInputMessage } from '@/screen/input';

export function ScreenKeyboard({ send, close, ready }: {
  ready: boolean;
  send(message: ScreenInputMessage): void;
  close(): void;
}) {
  const field = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState('');
  return (
    <form className='flex min-w-0 shrink-0 items-center gap-1 border-b bg-background p-1.5' aria-label='Screen keyboard'
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || !draft) return;
        send({ text: { text: draft } });
        setDraft('');
        field.current?.focus();
      }}>
      <Input autoFocus ref={field} aria-label='Text to type on the Mac' placeholder='Type on the Mac…' autoComplete='off'
        autoCorrect='off' autoCapitalize='off' spellCheck={false} maxLength={MAX_TEXT} enterKeyHint='send'
        className='h-8 min-w-0 flex-1 text-base md:text-sm' value={draft} onChange={(event) => setDraft(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }} />
      <Button type='submit' disabled={!ready || !draft} className='h-8 px-3 pointer-coarse:h-9'>Type</Button>
      <Button type='button' size='icon-lg' variant='outline' aria-label='Press Return on the Mac' title='Press Return on the Mac'
        disabled={!ready || !!draft} onClick={() => { send({ key: { action: 'press', code: 'Enter' } }); field.current?.focus(); }}>
        <HugeiconsIcon icon={ArrowTurnBackwardIcon} strokeWidth={1.8} />
      </Button>
      <Button type='button' size='icon-lg' variant='ghost' aria-label='Hide keyboard' onClick={close}>
        <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.8} />
      </Button>
    </form>
  );
}
