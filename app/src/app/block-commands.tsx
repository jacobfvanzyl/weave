import { createContext, useContext, useLayoutEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useCommand } from '@/app/commands';

type BlockCommand = 'thread.changes' | 'thread.outline' | 'thread.find' | 'composer.focus';
type Handlers = Partial<Record<BlockCommand, () => void>>;
const Register = createContext<Dispatch<SetStateAction<Handlers>> | undefined>(undefined);
const Available = createContext<Handlers>({});

/** The rail and its body share these handlers, even when another Block has the keyboard. */
export function BlockCommands({ children }: { children: ReactNode }) {
  const [commands, register] = useState<Handlers>({});
  return (
    <Register.Provider value={register}>
      <Available.Provider value={commands}>{children}</Available.Provider>
    </Register.Provider>
  );
}

export const useBlockCommands = () => useContext(Available);

/** One handler for the Block's own rail and, while focused, the keyboard and palette.
 * Only a change of availability should redraw the rail as the transcript streams. */
export function useBlockCommand(id: BlockCommand, run: () => void, focused: boolean, enabled = true) {
  useCommand(id, run, focused && enabled);
  const register = useContext(Register);
  const latest = useRef(run);
  latest.current = run;
  useLayoutEffect(() => {
    if (!register || !enabled) return;
    const invoke = () => latest.current();
    register((current) => ({ ...current, [id]: invoke }));
    return () => register((current) => current[id] === invoke ? { ...current, [id]: undefined } : current);
  }, [id, enabled, register]);
}
