// Local UI fixture only. No filesystem, scheduler or service.
import type { LocalSync, SyncPair, SyncSnapshot } from '../project-sync';

export function syncFixture(): LocalSync {
  const attachment = 'a'.repeat(64);
  const base = { revision: 14, revisionId: 'b'.repeat(64) };
  const folder = '/Users/owner/Projects/Fieldwork';
  const files = 784,
    bytes = 34 << 20;
  const change = { id: 'd'.repeat(64), size: 34, executable: false };
  const conflict = {
    id: 'c'.repeat(64),
    path: 'src/notes.ts',
    local: change,
    remote: { ...change, id: 'f'.repeat(64) },
  };
  const snapshot: SyncSnapshot = {
    state: 'clean',
    files,
    bytes,
    base,
    head: base,
    dirty: false,
    installing: false,
    pending: false,
    retained: 0,
    conflicts: [],
    blocked: [],
    conflictsCount: 0,
    blockedCount: 0,
  };
  let pair: SyncPair | undefined;
  return async (project, request) => {
    if (request.kind !== 'sync')
      return {
        kind: 'preview',
        approval: attachment,
        project,
        mode: 'match',
        folder,
        base,
        head: base,
        files,
        bytes,
        git: true,
        untracked: 1,
        includeUntracked: false,
        automatic: true,
        notice: '',
        excluded: 4,
        examples: ['.env', '.git', 'notes.tmp', 'node_modules'],
      };
    const cmd = request.command;
    if (cmd.kind === 'attach')
      pair = {
        attachment,
        folder,
        stateFolder: '/Users/owner/Projects/.weave-sync-fixture',
        observedAt: Date.now(),
        lastSync: Date.now(),
        initialized: true,
        automatic: true,
        paused: false,
        detached: false,
        project,
        retryAt: null,
        running: false,
        error: null,
        rescued: null,
        snapshot,
      };
    if (cmd.kind === 'compare')
      return {
        kind: 'comparison',
        project,
        attachment,
        base,
        conflict,
        macText: "export const title = 'Day trip';\n",
        projectText: "export const title = 'Field notes';\n",
      };
    if (cmd.kind === 'control' && pair) {
      if (cmd.step.kind === 'retry')
        pair.snapshot = { ...snapshot, state: 'conflict', conflicts: [conflict], conflictsCount: 1 };
      if (cmd.step.kind === 'resolve') pair.snapshot = snapshot;
      if (cmd.step.kind === 'pause' || cmd.step.kind === 'resume') pair.paused = cmd.step.kind === 'pause';
      if (cmd.step.kind === 'detach' || cmd.step.kind === 'reattach')
        pair.detached = cmd.step.kind === 'detach';
    }
    return { kind: 'status', project, attachments: pair ? [{ ...pair }] : [] };
  };
}
