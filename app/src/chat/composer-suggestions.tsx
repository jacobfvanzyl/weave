import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon, File01Icon, Folder01Icon } from '@hugeicons/core-free-icons';
import type { AvailableCommand } from '@/chat/transcript-types';
import { Button } from '@/components/ui/button';
import { insertPath, pathToken, usePathOptions, type ComposerFiles, type PathOption } from './composer-paths';

type Option = PathOption | { kind: 'command'; name: string; description: string };

/** Commands starting with the text after the slash come before matches inside the name. */
function commandMatches(commands: AvailableCommand[], text: string): Option[] {
  const match = /^\/(\S*)$/.exec(text);
  if (!match) return [];
  const query = match[1].toLowerCase();
  const named = commands.filter(({ name }) => name.toLowerCase().startsWith(query));
  const mentioned = commands.filter(({ name }) => !name.toLowerCase().startsWith(query) && name.toLowerCase().includes(query));
  return [...named, ...mentioned].map(({ name, description }) => ({ kind: 'command', name, description }));
}

function Suggestion({ option }: { option: Option }) {
  if (option.kind === 'command') {
    return (
      <>
        <span className="max-w-[55%] shrink-0 truncate font-mono font-medium">/{option.name}</span>
        <span className="min-w-0 truncate text-muted-foreground">{option.description}</span>
      </>
    );
  }
  return (
    <>
      <HugeiconsIcon icon={option.kind === 'directory' ? Folder01Icon : File01Icon} strokeWidth={1.75}
        className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <span className="truncate" title={option.name}>{option.name}{option.kind === 'directory' ? '/' : ''}</span>
    </>
  );
}

/** Keep the keyboard in this Block's textarea, even when a suggestion is picked by hand. */
export function useComposerSuggestions(commands: AvailableCommand[], files: ComposerFiles | undefined, text: string,
  edit: (text: string, caret?: number) => void) {
  const id = useId();
  const list = useRef<HTMLUListElement>(null);
  const [editing, setEditing] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  // Opening a draft or quoting a message shouldn't ask the Host for anything.
  const [typed, setTyped] = useState<{ text: string; caret: number }>();
  const open = editing && !dismissed;
  const token = open && files && typed?.text === text ? pathToken(text, typed.caret) : undefined;
  const paths = usePathOptions(files, token);
  const matches = paths?.options ?? (open ? commandMatches(commands, text) : []);
  const selected = highlight < matches.length ? highlight : 0;
  const active = matches[selected];
  const hint = editing && commands.find(({ name }) => text === `/${name} `)?.input?.hint;

  useLayoutEffect(() => {
    if (active) list.current?.children[selected]?.scrollIntoView?.({ block: 'nearest' });
  }, [selected, active?.name]);

  function changed(field: HTMLTextAreaElement) {
    setHighlight(0);
    setDismissed(false);
    setTyped(files && field.value.includes('@') && field.selectionStart === field.selectionEnd
      ? { text: field.value, caret: field.selectionStart }
      : undefined);
  }

  function pick(option: Option) {
    setHighlight(0);
    if (option.kind === 'command') {
      edit(`/${option.name} `);
    } else if (token) {
      const next = insertPath(text, token, option);
      setTyped(option.kind === 'directory' ? next : undefined);
      edit(next.text, next.caret);
    }
  }

  const dismiss = () => setDismissed(true);
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((!active && !paths) || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) return;
    switch (event.key) {
      case 'ArrowDown':
      case 'ArrowUp':
        if (!active) return;
        setHighlight((selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
        break;
      case 'Tab':
      case 'Enter':
        if (active) pick(active);
        else if (event.key !== 'Enter' || !paths?.loading) return;
        break;
      case 'Escape':
        dismiss();
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  };

  return {
    changed,
    input: {
      onKeyDown,
      onFocus: () => { setEditing(true); setHighlight(0); setDismissed(false); },
      onBlur: () => { setEditing(false); setTyped(undefined); },
      onSelect: ({ currentTarget: field }: React.SyntheticEvent<HTMLTextAreaElement>) => {
        // A Tab pick can dispatch select for the old text before React commits the new directory.
        const text = field.value;
        const caret = field.selectionStart === field.selectionEnd ? field.selectionStart : undefined;
        setTyped((current) => current?.text === text && current.caret !== caret ? undefined : current);
      },
      'aria-autocomplete': commands.length || files ? 'list' as const : undefined,
      'aria-controls': active ? id : undefined,
      'aria-activedescendant': active ? `${id}-${selected}` : undefined,
      'aria-describedby': hint || paths ? `${id}-hint` : undefined,
    },
    suggestions: paths || active ? (
      <div className="flex max-h-56 min-h-0 flex-col rounded-xl border bg-popover p-1 text-xs text-popover-foreground shadow-sm">
        {paths && (
          <div className="flex min-w-0 items-center gap-2 pl-2.5 text-muted-foreground">
            <span id={`${id}-hint`} role="status" className="flex-1 truncate">
              {paths.note ?? (active ? `Insert path · ${token?.directory || 'Thread directory'}` : 'No matching files or folders')}
            </span>
            <Button type="button" size="icon-sm" variant="ghost" aria-label="Dismiss path suggestions"
              className="pointer-coarse:size-9" onMouseDown={(event) => event.preventDefault()} onClick={dismiss}>
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
            </Button>
          </div>
        )}
        {active && (
          <ul ref={list} id={id} role="listbox" aria-label={paths ? 'Files and folders' : 'Agent commands'}
            data-slot={paths ? 'path-suggestions' : 'command-suggestions'}
            className="min-h-0 overflow-y-auto overscroll-contain">
            {matches.map((option, index) => (
              <li key={option.name} role="option" id={`${id}-${index}`} aria-selected={index === selected}
                className="flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 aria-selected:bg-muted pointer-coarse:min-h-11"
                onPointerMove={(event) => { if (event.pointerType === 'mouse') setHighlight(index); }}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => pick(option)}>
                <Suggestion option={option} />
              </li>
            ))}
          </ul>
        )}
      </div>
    ) : hint ? (
      <p id={`${id}-hint`} className="truncate px-2 text-xs text-muted-foreground">{hint}</p>
    ) : null,
  };
}
