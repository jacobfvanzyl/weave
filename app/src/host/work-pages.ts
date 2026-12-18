import type { ProcessInfo, ThreadOverview } from '../../../protocol/thread/v2';

// Every page is newest first. Never replace good results with half of a
// failed refresh, or chase a corrupt server cursor forever.
export async function collectPages<T>(
  read: (before: number | null) => Promise<{ items: T[]; before: number | null }>,
  key: (row: T) => string,
) {
  let before: number | null = null;
  const rows = new Map<string, T>();
  do {
    const page = await read(before);
    if (page.before !== null && (!Number.isSafeInteger(page.before) || page.before <= 0 ||
      !page.items.length || (before !== null && page.before >= before))) throw Error('Invalid directory cursor.');
    for (const item of page.items) {
      const id = key(item);
      if (rows.has(id)) throw Error('Duplicate directory entry.');
      rows.set(id, item);
    }
    before = page.before;
  } while (before !== null);
  return [...rows.values()];
}

const timestamp = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;
export function validOverview(row: ThreadOverview, validId: (id: string) => boolean) {
  if (row?.canTurnIntoBot != null && typeof row.canTurnIntoBot !== 'boolean') return false;
  const { activity, decision, bot, title, updatedAt } = row;
  return validId(row.threadId) && timestamp(updatedAt) &&
    (bot === null || typeof bot === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,47}$/.test(bot)) &&
    (title === null || typeof title === 'string' && title.length <= 200) &&
    (activity === 'waiting' ? !!decision &&
      (decision.kind === 'approval' || decision.kind === 'question') &&
      typeof decision.generation === 'string' && !!decision.generation &&
      typeof decision.requestId === 'string' && !!decision.requestId :
      decision === null && ['idle', 'running', 'closed'].includes(activity));
}

// Only searchable metadata. Process controls, receipts and diagnostic
// details stay in the Process view. Listing never requests a log or screen.
export function processSummary(p: ProcessInfo) {
  const { id, name, mode, state, computer, tree, directory, environment, createdAt } = p;
  if (![name, computer, tree, directory, environment].every(v => typeof v === 'string') || !timestamp(createdAt) ||
      !['command', 'terminal', 'background'].includes(mode) ||
      !['queued', 'starting', 'running', 'stopping', 'publishing', 'conflict', 'succeeded', 'failed', 'cancelled', 'unknown'].includes(state)) {
    throw Error('Invalid Process summary.');
  }
  return { id, name, mode, state, computer, tree, directory, environment, createdAt };
}

export type ProcessSummary = ReturnType<typeof processSummary>;
