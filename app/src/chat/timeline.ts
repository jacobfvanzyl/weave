// Flat, deterministic projection from an `AcpTranscript` to `TimelineRow[]` (WVE-268).
//
// Replaces the nested `WorkRun` + `TurnFold` pipeline with a single flat row list:
// - Pinned entries (final answers, pending permissions, pending/answered elicitations, compactions,
//   diagnostics, active subagents) are always emitted as top-level sibling rows — no hidden-row
//   hole-punching.
// - Foldable work between pinned rows collapses into one `WorkLogRow` whose `steps` are flat
//   chronological trace items (normalized tool calls, 1-line thought previews, intermediate
//   commentary, plans, completed subagents), never cards inside cards.
import type {
  EntryTimes,
  TranscriptClientTool,
  TranscriptCompaction,
  TranscriptDiagnostic,
  TranscriptElicitation,
  TranscriptEntry,
  TranscriptMessage,
  TranscriptPlan,
  TranscriptSessionMessage,
  TranscriptSubagent,
  TranscriptSubagentRow,
  TranscriptToolCall,
  TranscriptVisual,
  TurnEnd,
} from './acp-transcript';
import { isPrompt } from './acp-transcript';
import { messageText } from './message-text';
import {
  type NormalizedToolCall,
  normalizeToolCall,
  summarizeThought,
  summarizeToolCounts,
  toolCallSummaryText,
} from './conventions';

/** When the final message splits, both rows still point at the original journal chunks. */
export type TimelineMessage = TranscriptMessage & { source?: { messageId: string; firstChunk: number } };

/** One chronological step inside a collapsible `WorkLogRow`. */
export type WorkLogStep =
  | { kind: 'tool'; id: string; entry: TranscriptToolCall & EntryTimes; normalized: NormalizedToolCall }
  | { kind: 'thought'; id: string; entry: TranscriptMessage & EntryTimes; summary?: string }
  | { kind: 'commentary'; id: string; entry: TimelineMessage & EntryTimes }
  | { kind: 'plan'; id: string; entry: TranscriptPlan & EntryTimes }
  | { kind: 'subagent'; id: string; entry: TranscriptSubagentRow & EntryTimes }
  | { kind: 'session-message'; id: string; entry: TranscriptSessionMessage & EntryTimes }
  | { kind: 'elicitation'; id: string; entry: TranscriptElicitation & EntryTimes }
  | { kind: 'client-tool'; id: string; entry: TranscriptClientTool & EntryTimes };

/** A live or folded work trace row: flat chronological `steps`, no nested cards. */
export type WorkLogRow = {
  kind: 'work-log';
  id: string;
  mode: 'working' | 'worked' | 'continued' | 'stopped';
  steps: WorkLogStep[];
  /** A published page divides the steps in the DOM, but they share one fold button. */
  continuationOf?: string;
  /** Count of tool calls by ACP category ("2 commands, 1 edit"), if any. */
  summary?: string;
  failedCount: number;
  /** Normalized description of the latest active step while `mode === 'working'`. */
  activeStep?: string;
  /** Epoch ms when live work started (for DOM-ticked elapsed display while `working`). */
  since?: number;
  /** Total elapsed duration in ms once finished/stopped. */
  took?: number;
};

/** Only the projection can tell whether the next visible reply already says this. */
export type TimelineVisual = TranscriptVisual & { adjacentReply?: string };

/** The selected revision may differ from the one published beside the reply. */
export function visualCaption(entry: TimelineVisual, visual = entry.revisions.at(-1)!) {
  return visual.text.trim() === entry.adjacentReply ? undefined : visual.text;
}

/** One top-level row rendered directly in the thread's scroller. */
export type TimelineRow =
  | { kind: 'visual'; id: string; entry: TimelineVisual }
  | { kind: 'message'; id: string; entry: TimelineMessage }
  | WorkLogRow
  | { kind: 'tool'; id: string; entry: TranscriptToolCall; normalized: NormalizedToolCall }
  | { kind: 'plan'; id: string; entry: TranscriptPlan }
  | { kind: 'compaction'; id: string; entry: TranscriptCompaction }
  | { kind: 'elicitation'; id: string; entry: TranscriptElicitation }
  | { kind: 'client-tool'; id: string; entry: TranscriptClientTool }
  | { kind: 'diagnostic'; id: string; entry: TranscriptDiagnostic }
  | { kind: 'subagent'; id: string; entry: TranscriptSubagentRow }
  | { kind: 'session-message'; id: string; entry: TranscriptSessionMessage };

/** Extra turn metadata alongside `entries`: how each turn ended, and subagents still running. */
export type TurnContext = {
  turnEnds?: Record<string, TurnEnd>;
  subagents?: TranscriptSubagent[];
};

const isPureThought = (entry: TranscriptEntry): boolean =>
  entry.kind === 'message'
  && entry.role === 'assistant'
  && entry.chunks.length > 0
  && entry.chunks.every(({ kind }) => kind === 'thought');

const isSteer = (entry: TranscriptEntry): boolean =>
  entry.kind === 'message' && entry.role === 'user' && Boolean(entry.steer);

const isPendingPermission = (entry: TranscriptEntry): boolean =>
  entry.kind === 'tool' && entry.permission?.status === 'pending';

const isPendingRequest = (entry: TranscriptEntry) =>
  isPendingPermission(entry)
  || ((entry.kind === 'elicitation' || entry.kind === 'client-tool') && entry.status === 'pending');

/** Index after the last thought chunk in `message`, or 0 when there is none. */
const afterThinking = (message: TranscriptMessage): number => {
  for (let index = message.chunks.length - 1; index >= 0; index -= 1) {
    if (message.chunks[index].kind === 'thought') return index + 1;
  }
  return 0;
};

/** An assistant message that says something non-empty after its thinking, which can end a turn. */
const hasAnswerContent = (entry: TranscriptEntry): entry is TranscriptMessage =>
  entry.kind === 'message'
  && entry.role === 'assistant'
  && !entry.pinned
  && entry.chunks.slice(afterThinking(entry)).some((chunk) =>
    chunk.kind === 'message' && chunk.content.some((block) => block.type !== 'text' || block.text.trim() !== ''));

const splitCache = new WeakMap<TranscriptMessage, { preWork?: TimelineMessage; answer: TimelineMessage }>();

/**
 * Split a turn's final message when leading thinking (or pre-thinking text) precedes the final
 * answer chunks. Cached per `TranscriptMessage` identity so React views stay stable.
 */
function splitAnswerMessage(message: TranscriptMessage): { preWork?: TimelineMessage; answer: TimelineMessage } {
  const cached = splitCache.get(message);
  if (cached) return cached;
  const at = afterThinking(message);
  const parts = at === 0
    ? { answer: message }
    : {
        preWork: { ...message, source: { messageId: message.id, firstChunk: 0 }, id: `${message.id}:work`, chunks: message.chunks.slice(0, at) },
        answer: { ...message, source: { messageId: message.id, firstChunk: at }, chunks: message.chunks.slice(at) },
      };
  splitCache.set(message, parts);
  return parts;
}

/** Convert an entry directly into its top-level `TimelineRow`. */
function entryToRow(entry: TranscriptEntry): TimelineRow {
  switch (entry.kind) {
    case 'visual':
      return { kind: 'visual', id: entry.id, entry };
    case 'message':
      return { kind: 'message', id: entry.id, entry };
    case 'tool':
      return { kind: 'tool', id: entry.id, entry, normalized: normalizeToolCall(entry) };
    case 'plan':
      return { kind: 'plan', id: entry.id, entry };
    case 'compaction':
      return { kind: 'compaction', id: entry.id, entry };
    case 'elicitation':
      return { kind: 'elicitation', id: entry.id, entry };
    case 'client-tool':
      return { kind: 'client-tool', id: entry.id, entry };
    case 'diagnostic':
      return { kind: 'diagnostic', id: entry.id, entry };
    case 'subagent':
      return { kind: 'subagent', id: entry.id, entry };
    case 'session-message':
      return { kind: 'session-message', id: entry.id, entry };
  }
}

/** Convert a foldable entry into a `WorkLogStep`. */
function entryToStep(entry: TranscriptEntry): WorkLogStep | undefined {
  switch (entry.kind) {
    case 'tool':
      return { kind: 'tool', id: entry.id, entry, normalized: normalizeToolCall(entry) };
    case 'message':
      return isPureThought(entry)
        ? { kind: 'thought', id: entry.id, entry, summary: summarizeThought(entry) }
        : { kind: 'commentary', id: entry.id, entry };
    case 'plan':
      return { kind: 'plan', id: entry.id, entry };
    case 'subagent':
      return { kind: 'subagent', id: entry.id, entry };
    case 'session-message':
      return { kind: 'session-message', id: entry.id, entry };
    case 'elicitation':
      return { kind: 'elicitation', id: entry.id, entry };
    case 'client-tool':
      return { kind: 'client-tool', id: entry.id, entry };
    default:
      return undefined;
  }
}

/** Step label shown on a live `working` row: normalized latest tool or thought preview. */
function stepPreview(step: WorkLogStep | undefined): string | undefined {
  if (!step) return undefined;
  if (step.kind === 'tool') return toolCallSummaryText(step.normalized);
  if (step.kind === 'thought') return step.summary ?? 'Thinking';
  return undefined;
}

function buildWorkLog(
  id: string,
  mode: WorkLogRow['mode'],
  steps: WorkLogStep[],
  options: { since?: number; took?: number; activeStep?: string } = {},
): WorkLogRow {
  const tools = steps
    .filter((step): step is Extract<WorkLogStep, { kind: 'tool' }> => step.kind === 'tool')
    .map(({ entry }) => entry);
  const failedCount = tools.filter(({ status }) => status === 'failed').length;
  const summary = summarizeToolCounts(tools);
  const activeStep = mode === 'working' ? (options.activeStep ?? stepPreview(steps.at(-1))) : undefined;
  return {
    kind: 'work-log',
    id,
    mode,
    steps,
    ...(summary ? { summary } : {}),
    failedCount,
    ...(activeStep ? { activeStep } : {}),
    ...(options.since !== undefined ? { since: options.since } : {}),
    ...(options.took !== undefined && options.took >= 0 ? { took: options.took } : {}),
  };
}

function stepTimes(steps: readonly WorkLogStep[], before?: TranscriptEntry): { since?: number; until?: number } {
  const starts = [
    ...(before?.kind === 'message' ? [before.updatedAt ?? before.startedAt] : []),
    steps[0]?.entry.startedAt,
  ].filter((value): value is number => value !== undefined);
  const updates = steps
    .map(({ entry }) => entry.updatedAt ?? entry.startedAt)
    .filter((value): value is number => value !== undefined);
  return {
    ...(starts.length > 0 ? { since: Math.min(...starts) } : {}),
    ...(updates.length > 0 ? { until: Math.max(...updates) } : {}),
  };
}

/**
 * Project an open slice of entries (a running turn, a failed turn, or pre-prompt entries).
 * Consecutive non-pending tool calls and pure thinking fold into a flat `WorkLogRow`; commentary,
 * pending permissions, and all other entries stay top-level rows in order.
 */
function projectOpenEntries(entries: readonly TranscriptEntry[], running: boolean): TimelineRow[] {
  const rows: TimelineRow[] = [];
  let run: WorkLogStep[] = [];
  let before: TranscriptEntry | undefined;

  const flushRun = (latest: boolean) => {
    const [first] = run;
    if (!first) return;
    const working = running && latest;
    const hasTool = run.some(({ kind }) => kind === 'tool');
    if (working || hasTool) {
      const { since, until } = stepTimes(run, before);
      rows.push(buildWorkLog(`work-${first.id}`, working ? 'working' : 'worked', run, {
        since: working ? since : undefined,
        took: !working && since !== undefined && until !== undefined ? until - since : undefined,
      }));
    } else {
      for (const step of run) rows.push(entryToRow(step.entry));
    }
    run = [];
  };

  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const isLast = index === entries.length - 1;
    if (entry.kind === 'tool' && entry.permission?.status === 'pending') {
      // Progress pauses at an approval. Keep the completed steps available, then
      // show the full request once, without a second copy under a running timer.
      flushRun(false);
      rows.push({ kind: 'tool', id: entry.id, entry, normalized: normalizeToolCall(entry) });
      before = entry;
      continue;
    }
    if (entry.kind === 'tool' || isPureThought(entry)) {
      const step = entryToStep(entry);
      if (step) run.push(step);
      continue;
    }
    flushRun(false);
    rows.push(entryToRow(entry));
    before = entry;
  }

  flushRun(true);

  const last = entries.at(-1);
  if (running && last?.kind === 'message' && last.role === 'user') {
    const since = last.startedAt ?? last.updatedAt;
    rows.push(buildWorkLog(`work-after-${last.id}`, 'working', [], { since }));
  }

  return rows;
}

/**
 * Whether an entry stays pinned at top level inside a finished turn rather than folding into its
 * `WorkLogRow`. Pinned items emit as sibling rows in chronological order (zero hole-punching).
 */
function isPinnedInFinishedTurn(entry: TranscriptEntry, runningSubagents: ReadonlySet<string>): boolean {
  switch (entry.kind) {
    case 'message': return !!entry.pinned;
    case 'visual':
    case 'compaction':
    case 'diagnostic':
      return true;
    case 'elicitation':
      return entry.status === 'pending'
        || entry.status === 'answered'
        || entry.status === 'elsewhere'
        || entry.status === 'completed';
    case 'subagent':
      return runningSubagents.has(entry.subagentId);
    default:
      return isPendingRequest(entry);
  }
}

/**
 * Project a finished or cancelled turn into a flat list of `TimelineRow`s:
 * - Prompt, steers, pinned items, and the final answer emit at top level.
 * - Contiguous foldable work between them collapses into flat `WorkLogRow`s (`worked` / `stopped`
 *   for the prompt's segment, `continued` after a steer).
 * - After the final answer, only completed tool calls and pure thinking fold; anything else stays visible.
 */
function projectFinishedTurn(
  entries: readonly TranscriptEntry[],
  end: TurnEnd | undefined,
  runningSubagents: ReadonlySet<string>,
): TimelineRow[] {
  const [prompt] = entries;
  let finalIndex = -1;
  for (let index = entries.length - 1; index > 0; index -= 1) {
    if (hasAnswerContent(entries[index])) {
      finalIndex = index;
      break;
    }
  }

  let finalAnswer: TranscriptMessage | undefined;
  const parted: TranscriptEntry[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (index === finalIndex) {
      const { preWork, answer } = splitAnswerMessage(entries[index] as TranscriptMessage);
      finalAnswer = answer;
      if (preWork) parted.push(preWork);
      parted.push(answer);
    } else {
      parted.push(entries[index]);
    }
  }

  const finalAt = finalAnswer ? parted.indexOf(finalAnswer) : parted.length;

  type Segment = {
    anchor: TranscriptEntry;
    isSteer: boolean;
    entries: { entry: TranscriptEntry; pinned: boolean }[];
  };

  // Partition everything after `prompt` into segments split by `steer` messages once work has begun.
  const sequence: ({ kind: 'row'; entry: TranscriptEntry } | { kind: 'segment'; segment: Segment })[] = [
    { kind: 'row', entry: prompt },
  ];
  let current: Segment | undefined;

  for (let index = 1; index < parted.length; index += 1) {
    const entry = parted[index];
    if (isSteer(entry)) {
      if (current?.isSteer && current.entries.length === 0) {
        current.anchor = entry;
        sequence.splice(-1, 1, { kind: 'row', entry }, { kind: 'segment', segment: current });
        continue;
      }
      sequence.push({ kind: 'row', entry });
      if (!current) continue;
      current = { anchor: entry, isSteer: true, entries: [] };
      sequence.push({ kind: 'segment', segment: current });
      continue;
    }
    if (!current) {
      current = { anchor: prompt, isSteer: false, entries: [] };
      sequence.push({ kind: 'segment', segment: current });
    }
    const trailing = index > finalAt;
    const pinned = index === finalAt
      || (trailing
        ? !(isPureThought(entry) || (entry.kind === 'tool' && entry.status === 'completed' && !isPendingPermission(entry)))
        : isPinnedInFinishedTurn(entry, runningSubagents));
    current.entries.push({ entry, pinned });
  }

  const rows: TimelineRow[] = [];

  for (const item of sequence) {
    if (item.kind === 'row') {
      rows.push(entryToRow(item.entry));
      continue;
    }
    const { anchor, isSteer: steerSegment, entries: segmentEntries } = item.segment;
    const baseMode: WorkLogRow['mode'] = steerSegment ? 'continued' : end?.end === 'stopped' ? 'stopped' : 'worked';
    const anchorStart = anchor.startedAt ?? anchor.updatedAt;
    const segmentUpdates = segmentEntries
      .map(({ entry }) => entry.updatedAt ?? entry.startedAt)
      .filter((value): value is number => value !== undefined);
    const segmentEnd = steerSegment
      ? (segmentUpdates.length > 0 ? Math.max(...segmentUpdates) : undefined)
      : (end?.endedAt ?? (segmentUpdates.length > 0 ? Math.max(...segmentUpdates) : undefined));
    const segmentTook = anchorStart !== undefined && segmentEnd !== undefined ? segmentEnd - anchorStart : undefined;

    let emittedPrimaryLog = false;
    let bucket: WorkLogStep[] = [];
    let beforeBucket: TranscriptEntry | undefined = anchor;
    let group: WorkLogRow | undefined;
    let following: WorkLogStep[] = [];
    const endGroup = () => {
      if (group && following.length) {
        const all = buildWorkLog(group.id, group.mode, [...group.steps, ...following]);
        group.summary = all.summary;
        group.failedCount = all.failedCount;
      }
      group = undefined;
      following = [];
    };

    const flushBucket = () => {
      if (bucket.length === 0) return;
      const isPrimary = !emittedPrimaryLog;
      emittedPrimaryLog = true;
      const { since, until } = stepTimes(bucket, beforeBucket);
      const bucketTook = since !== undefined && until !== undefined ? until - since : undefined;
      const id = isPrimary ? `work-${anchor.id}` : `work-${bucket[0].id}`;
      const mode: WorkLogRow['mode'] = isPrimary ? baseMode : 'worked';
      const took = isPrimary ? (segmentTook ?? bucketTook) : bucketTook;
      const log = buildWorkLog(id, mode, bucket, { took });
      if (group) {
        log.continuationOf = group.id;
        following.push(...bucket);
      } else group = log;
      rows.push(log);
      bucket = [];
    };

    for (const { entry, pinned } of segmentEntries) {
      if (pinned) {
        flushBucket();
        if (entry.kind !== 'visual') endGroup();
        rows.push(entryToRow(entry));
        beforeBucket = entry;
        continue;
      }
      const step = entryToStep(entry);
      if (step) {
        bucket.push(step);
      } else {
        flushBucket();
        endGroup();
        rows.push(entryToRow(entry));
        beforeBucket = entry;
      }
    }
    flushBucket();
    endGroup();
  }

  return rows;
}

/**
 * Project a transcript's entries into a flat, deterministic list of `TimelineRow`s.
 *
 * Each turn runs from one user prompt to the next. Finished/cancelled turns collapse foldable work
 * into flat `WorkLogRow`s while keeping pinned items (final answer, steers, pending permissions,
 * answered/pending elicitations, compactions, diagnostics, running subagents) as top-level sibling
 * rows. Running and failed turns stay open with consecutive tool/thought steps grouped into
 * compact `WorkLogRow`s.
 */
export function deriveTimelineRows(
  entries: readonly TranscriptEntry[],
  running: boolean,
  { turnEnds = {}, subagents = [] }: TurnContext = {},
): TimelineRow[] {
  const starts: number[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    if (isPrompt(entries[index])) starts.push(index);
  }
  const rows: TimelineRow[] = projectOpenEntries(entries.slice(0, starts[0]), !starts.length && running);
  const runningSubagents = new Set(subagents.filter(({ state }) => state === 'running').map(({ threadId }) => threadId));

  for (let turn = 0; turn < starts.length; turn += 1) {
    const start = starts[turn];
    const next = starts[turn + 1] ?? entries.length;
    const latest = running && turn === starts.length - 1;
    const turnEntries = entries.slice(start, next);
    const end = turnEnds[turnEntries[0].id];
    if (latest || end?.end === 'failed') {
      rows.push(...projectOpenEntries(turnEntries, latest));
    } else {
      rows.push(...projectFinishedTurn(turnEntries, end, runningSubagents));
    }
  }

  // Keep the real reply and its actions. A later revision, interrupted answer,
  // or intervening row must never lose its own text alternative.
  rows.forEach((row, index) => {
    if (row.kind !== 'visual') return;
    const next = rows[index + 1];
    if (next?.kind === 'message' && next.entry.role === 'assistant') {
      row.entry = { ...row.entry, adjacentReply: messageText(next.entry).trim() };
    }
  });
  return rows;
}

/** Human-readable duration: "45s", "2m 17s", "1h 5m". */
export function durationText(milliseconds: number): string {
  const seconds = Math.max(0, Math.round(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return seconds % 60 === 0 ? `${minutes}m` : `${minutes}m ${seconds % 60}s`;
  const hours = Math.floor(minutes / 60);
  return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
}

/** Primary heading on a `WorkLogRow`: "Working", "Worked for 2m 17s", "Continued for 40s", "You stopped after 1m 5s". */
export function workLogLabel({ mode, took }: Pick<WorkLogRow, 'mode' | 'took'>): string {
  if (mode === 'working') return 'Working';
  const time = took === undefined ? undefined : durationText(took);
  switch (mode) {
    case 'worked':
      return time ? `Worked for ${time}` : 'Worked';
    case 'continued':
      return time ? `Continued for ${time}` : 'Continued';
    case 'stopped':
      return time ? `You stopped after ${time}` : 'You stopped the turn';
  }
}
