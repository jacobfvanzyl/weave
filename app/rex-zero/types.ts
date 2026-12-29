export type Session = { id: string; label: string };
export type Block = { id: string; label: string; host: string; terminal: boolean };
export type Tab = { id: string; label: string; blocks: Block[] };
export type Project = { name: string; sessions: Session[] };
export type Size = { cols: number; rows: number };

export type Update =
  | { kind: 'directory'; opening: boolean; projects: Project[] }
  | { kind: 'layout'; session: string; tabs: Tab[]; selected?: string }
  | { kind: 'snapshot' | 'output'; data: string }
  | { kind: 'resize'; size: Size; mine: boolean; owned: boolean }
  | { kind: 'offline'; reason: string };

export type Command =
  | { kind: 'start' }
  | { kind: 'open'; session: string; block?: string }
  | { kind: 'input'; text: string }
  | { kind: 'fit'; size: Size }
  | { kind: 'disconnect' };

export type Bridge = {
  send(generation: number, command: Command): Promise<void>;
  receive(generation: number, update: Update): void;
};
