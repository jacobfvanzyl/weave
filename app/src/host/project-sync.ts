// Scoped to the paired native Mac. Nothing here can name a new local
// file. Only an OS picker or a verified import supplies a folder.
import type { ProjectRevision } from './project-folder';

export type SyncPreview = {
  kind: 'preview';
  project: string;
  approval: string;
  folder: string;
  git: boolean;
  mode: 'hydrate' | 'match';
  automatic: boolean;
  base: ProjectRevision;
  head: ProjectRevision;
  bytes: number;
  files: number;
  excluded: number;
  examples: string[];
  includeUntracked: boolean;
  untracked: number;
  notice: string;
};

export type Version = { id: string; size: number; executable: boolean };
export type Conflict = { id: string; path: string; local: Version | null; remote: Version | null };
export type Displaced = { id: string; path: string; current: Version; original: Version };
export type SyncSnapshot = {
  state: 'clean' | 'pending' | 'dirty' | 'conflict' | 'blocked' | 'detached';
  files: number;
  bytes: number;
  retained: number;
  pending: boolean;
  installing: boolean;
  dirty: boolean;
  base: ProjectRevision | null;
  head: ProjectRevision | null;
  blocked: Displaced[];
  blockedCount: number;
  conflicts: Conflict[];
  conflictsCount: number;
};
export type SyncPair = {
  project: string;
  attachment: string;
  folder: string;
  stateFolder: string;
  automatic: boolean;
  paused: boolean;
  detached: boolean;
  initialized: boolean;
  running: boolean;
  error: string | null;
  observedAt: number | null;
  lastSync: number | null;
  retryAt: number | null;
  rescued: string | null;
  snapshot: SyncSnapshot | null;
};
export type SyncStatus = { kind: 'status'; project: string; attachments: SyncPair[] };
export type Comparison = {
  kind: 'comparison';
  project: string;
  attachment: string;
  conflict: Conflict;
  macText: string | null;
  projectText: string | null;
  base: ProjectRevision;
};
export type SyncStep =
  | { kind: 'pause' | 'resume' | 'retry' | 'detach' | 'reattach' }
  | { kind: 'resolve'; conflict: string; choice: 'local' | 'remote' }
  | { kind: 'preserve'; version: string };
export type SyncCommand =
  | { kind: 'status'; refresh?: boolean }
  | { kind: 'attach'; approval: string }
  | { kind: 'control'; attachment: string; step: SyncStep }
  | { kind: 'compare'; attachment: string; conflict: string };
export type SyncAction =
  | { kind: 'chooseSync'; include: boolean }
  | { kind: 'syncImport'; approval: string; include: boolean }
  | { kind: 'sync'; command: SyncCommand };
export type LocalSync = (
  project: string,
  action: SyncAction,
) => Promise<SyncStatus | SyncPreview | Comparison | null>;
