import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon } from '@hugeicons/core-free-icons';

const BAR_KEYS = [
  { title: 'esc', key: 'Escape', label: 'Escape' },
  { title: 'ctrl', key: 'Control', label: 'Control' },
  { title: 'tab', key: 'Tab', label: 'Tab' },
  { title: '←', key: 'ArrowLeft', label: 'Left' },
  { title: '↓', key: 'ArrowDown', label: 'Down' },
  { title: '↑', key: 'ArrowUp', label: 'Up' },
  { title: '→', key: 'ArrowRight', label: 'Right' },
] as const;

/** How long an arrow is held before it repeats, and how often it does, in milliseconds. */
const REPEAT = { after: 400, every: 70 };

/**
 * Esc, Ctrl, Tab and the arrows over a software keyboard, which has none of them, and a key that
 * hides it, which the iPhone's lacks. Ctrl is for the next key, from the bar or the keyboard.
 * Arrows repeat while held. A press leaves the keyboard with the terminal.
 */
export function TerminalKeyBar({ control, press }: { control: boolean; press(key: string): void }) {
  const repeating = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stop = () => clearTimeout(repeating.current);
  useEffect(() => stop, []);
  const down = (key: string) => (event: ReactPointerEvent) => {
    event.preventDefault();
    stop();
    press(key);
    if (!key.startsWith('Arrow')) return;
    const again = () => {
      press(key);
      repeating.current = setTimeout(again, REPEAT.every);
    };
    repeating.current = setTimeout(again, REPEAT.after);
  };
  const button = 'h-9 min-w-0 flex-1 rounded-md bg-secondary text-sm text-secondary-foreground select-none touch-manipulation active:bg-accent aria-pressed:bg-primary aria-pressed:text-primary-foreground';
  return (
    <div role='toolbar' aria-label='Terminal keys' data-slot='terminal-key-bar' className='flex shrink-0 gap-1.5 bg-background p-1.5'
      // The terminal keeps the keyboard: a tap here mustn't move it. WebKit moves it on the mouse
      // press it makes after a touch ends, which only cancelling the touch's end stops.
      onTouchEnd={(event) => event.preventDefault()} onMouseDown={(event) => event.preventDefault()}>
      {BAR_KEYS.map(({ title, key, label }) => (
        <button key={key} type='button' tabIndex={-1} aria-label={label} aria-pressed={key === 'Control' ? control : undefined} className={button}
          onPointerDown={down(key)} onPointerUp={stop} onPointerCancel={stop} onPointerLeave={stop}>
          {title}
        </button>
      ))}
      <button type='button' tabIndex={-1} aria-label='Hide keyboard' className={button} onPointerDown={down('Hide')}>
        <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} className='mx-auto size-4' />
      </button>
    </div>
  );
}
