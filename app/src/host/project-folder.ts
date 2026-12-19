// Only an opaque review can cross back to the Mac. The native file
// picker and the transfer receipts own all local path selection.
export type ProjectRevision = { revision: number; revisionId: string };
export type ImportEntry = {
  path: string;
  size: number;
  executable: boolean;
  action: 'add' | 'replace' | 'keep';
};
export type FolderReview = {
  project: string;
  folder: string;
  base: ProjectRevision;
  git: boolean;
  head: string | null;
  includeUntracked: boolean;
  files: ImportEntry[];
  kept: string[];
  ignored: string[];
  missing: string[];
  untracked: string[];
  bytes: number;
  additions: number;
  replacements: number;
  approval: string;
};
export type FolderReceipt = {
  project: string;
  published: ProjectRevision;
  operation: string;
  changes: number;
};
export type FolderAction =
  | { kind: 'choose' }
  | { kind: 'review'; approval: string; include: boolean }
  | { kind: 'import'; approval: string };
export type LocalFolder = (
  project: string,
  action: FolderAction,
) => Promise<FolderReview | FolderReceipt | null>;
