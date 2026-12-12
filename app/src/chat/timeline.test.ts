import { describe, expect, it } from 'vitest';
import type {
  TranscriptCompaction,
  TranscriptDiagnostic,
  TranscriptElicitation,
  TranscriptEntry,
  TranscriptMessage,
  TranscriptPlan,
  TranscriptSubagent,
  TranscriptSubagentRow,
  TranscriptToolCall,
  TurnEnd,
} from './acp-transcript';
import { createTranscript } from './acp-transcript';
import { follow, recordings } from './fixtures/recordings';
import {
  deriveTimelineRows,
  durationText,
  type TimelineRow,
  type TurnContext,
  type WorkLogRow,
  workLogLabel,
} from './timeline';

const tool = (
  id: string,
  toolKind: TranscriptToolCall['toolKind'] = 'execute',
  status: TranscriptToolCall['status'] = 'completed',
  extra: Partial<TranscriptToolCall> = {},
): TranscriptToolCall => ({
  id,
  kind: 'tool',
  toolCallId: id,
  title: `Run ${id}`,
  toolKind,
  status,
  content: [],
  locations: [],
  ...extra,
});

const message = (id: string, role: 'user' | 'assistant', kind: 'message' | 'thought' = 'message'): TranscriptMessage => ({
  id,
  kind: 'message',
  role,
  optimistic: false,
  chunks: [{ kind, content: [{ type: 'text', text: id }] }],
});

const steer = (id: string): TranscriptMessage => ({ ...message(id, 'user'), steer: true });

const thoughtful = (id: string, ...kinds: ('message' | 'thought')[]): TranscriptMessage => ({
  ...message(id, 'assistant'),
  chunks: kinds.map((kind, index) => ({ kind, content: [{ type: 'text', text: `${id} ${kind} ${index}` }] })),
});

const diagnostic = (id: string): TranscriptDiagnostic => ({ id, kind: 'diagnostic', severity: 'info', title: id });

const compaction = (id: string): TranscriptCompaction => ({
  id,
  kind: 'compaction',
  compactionId: id,
  status: 'completed',
  summary: [],
});

const elicitation = (id: string, status: TranscriptElicitation['status']): TranscriptElicitation => ({
  id,
  kind: 'elicitation',
  requestId: id,
  request: { mode: 'form', sessionId: 'main', message: id, requestedSchema: { type: 'object', properties: {} } },
  status,
});

const plan = (id: string): TranscriptPlan => ({ id, kind: 'plan', planId: id, format: 'entries', entries: [] });

const subagentRow = (id: string, subagentId: string, event: TranscriptSubagentRow['event'] = 'spawned'): TranscriptSubagentRow => ({
  id,
  kind: 'subagent',
  subagentId,
  event,
});

const at = <T extends TranscriptEntry>(entry: T, startedAt: number, updatedAt = startedAt): T => ({ ...entry, startedAt, updatedAt });

const outlineRow = (row: TimelineRow): string => {
  if (row.kind === 'work-log') {
    const label = workLogLabel(row);
    const steps = row.steps.map((step) => `${step.kind}:${step.id}`).join(' ');
    return `${label}${row.mode === 'working' ? '*' : ''}[${steps}]`;
  }
  return `${row.kind}:${row.id}`;
};

const outline = (entries: TranscriptEntry[], running = false, context?: TurnContext) =>
  deriveTimelineRows(entries, running, context).map(outlineRow);

const workLogs = (rows: TimelineRow[]) => rows.filter((row): row is WorkLogRow => row.kind === 'work-log');

describe('deriveTimelineRows', () => {
  it('groups consecutive tools and thinking into a flat work-log while running, keeping commentary top-level', () => {
    expect(outline([message('ask', 'user'), tool('a'), message('hm', 'assistant', 'thought'), tool('b'), message('done', 'assistant')], true))
      .toEqual(['message:ask', 'Worked[tool:a thought:hm tool:b]', 'message:done']);
    expect(outline([message('ask', 'user'), tool('a'), tool('b'), message('so', 'assistant'), tool('c')], true))
      .toEqual(['message:ask', 'Worked[tool:a tool:b]', 'message:so', 'Working*[tool:c]']);
  });

  it('shows live activity right after an unanswered user prompt', () => {
    expect(outline([message('ask', 'user')], true)).toEqual(['message:ask', 'Working*[]']);
    expect(outline([message('ask', 'user')])).toEqual(['message:ask']);
  });

  it('folds a finished turn into one flat work-log with no nested runs', () => {
    const work = [
      message('ask', 'user'),
      message('so', 'assistant'),
      tool('a'),
      tool('b'),
      message('then', 'assistant'),
      tool('c'),
      message('done', 'assistant'),
    ];
    expect(outline(work)).toEqual([
      'message:ask',
      'Worked[commentary:so tool:a tool:b commentary:then tool:c]',
      'message:done',
    ]);
  });

  it('keeps failed turns open while folding finished turns around them', () => {
    const failed = [message('ask', 'user'), message('so', 'assistant'), tool('a'), diagnostic('Turn failed')];
    const next = [message('ask2', 'user'), tool('b'), message('ok', 'assistant')];
    expect(outline([...failed, ...next], false, { turnEnds: { ask: { end: 'failed', endedAt: 9_000 } } })).toEqual([
      'message:ask',
      'message:so',
      'Worked[tool:a]',
      'diagnostic:Turn failed',
      'message:ask2',
      'Worked[tool:b]',
      'message:ok',
    ]);
  });

  it('labels cancelled turns as stopped with elapsed duration', () => {
    const stopped = [at(message('ask', 'user'), 1_000), tool('a'), diagnostic('Turn cancelled')];
    const rows = deriveTimelineRows(stopped, false, { turnEnds: { ask: { end: 'stopped', endedAt: 66_000 } } });
    expect(rows.map(outlineRow)).toEqual([
      'message:ask',
      'You stopped after 1m 5s[tool:a]',
      'diagnostic:Turn cancelled',
    ]);
  });

  it('splits leading thought chunks from a final answer message into the work-log', () => {
    const rows = deriveTimelineRows([message('ask', 'user'), tool('a'), thoughtful('reply', 'thought', 'message')], false);
    expect(rows.map(outlineRow)).toEqual([
      'message:ask',
      'Worked[tool:a thought:reply:work]',
      'message:reply',
    ]);
    const final = rows[2];
    expect(final.kind).toBe('message');
    if (final.kind === 'message') {
      expect(final.entry.chunks.map(({ kind }) => kind)).toEqual(['message']);
    }
  });

  it('emits pinned items (compactions, answered elicitations, diagnostics, pending permissions, running subagents) as flat top-level rows', () => {
    const pendingTool = tool('perm', 'edit', 'in_progress', {
      permission: { requestId: 'p1', options: [], status: 'pending' },
    });
    const runningSub: TranscriptSubagent = {
      threadId: 'main:sub',
      number: 1,
      state: 'running',
      transcript: createTranscript('main:sub'),
    };
    const entries: TranscriptEntry[] = [
      message('ask', 'user'),
      tool('a'),
      compaction('c1'),
      tool('b'),
      elicitation('q1', 'answered'),
      subagentRow('s1', 'main:sub', 'spawned'),
      pendingTool,
      plan('p1'),
      message('done', 'assistant'),
    ];
    expect(outline(entries, false, { subagents: [runningSub] })).toEqual([
      'message:ask',
      'Worked[tool:a]',
      'compaction:c1',
      'Worked[tool:b]',
      'elicitation:q1',
      'subagent:s1',
      'tool:perm',
      'Worked[plan:p1]',
      'message:done',
    ]);
  });

  it('pins a permission once and keeps earlier work, without a duplicate live preview', () => {
    const pendingTool = tool('perm', 'execute', 'in_progress', {
      title: 'Write b.txt',
      permission: { requestId: 'p1', options: [], status: 'pending' },
    });
    const rows = deriveTimelineRows([message('ask', 'user'), tool('a'), pendingTool], true);
    expect(rows.map(outlineRow)).toEqual(['message:ask', 'Worked[tool:a]', 'tool:perm']);
    expect(workLogs(rows)[0].activeStep).toBeUndefined();
    expect(deriveTimelineRows([message('ask', 'user'), pendingTool], true).map(outlineRow))
      .toEqual(['message:ask', 'tool:perm']);
  });

  it('splits a steered turn cleanly under Worked and Continued without hiding consecutive steers', () => {
    const entries: TranscriptEntry[] = [
      at(message('ask', 'user'), 1_000),
      at(tool('a'), 2_000, 3_000),
      at(steer('s1'), 4_000),
      at(steer('s2'), 5_000),
      at(tool('b'), 6_000, 10_000),
      at(message('done', 'assistant'), 11_000),
    ];
    const rows = deriveTimelineRows(entries, false, { turnEnds: { ask: { end: 'finished', endedAt: 11_000 } } });
    expect(rows.map(outlineRow)).toEqual([
      'message:ask',
      'Worked for 10s[tool:a]',
      'message:s1',
      'message:s2',
      'Continued for 6s[tool:b]',
      'message:done',
    ]);
  });

  it('handles trailing completed vs failed tool calls after the final answer as flat sibling rows', () => {
    expect(outline([message('ask', 'user'), tool('a'), message('done', 'assistant'), tool('b', 'execute', 'completed')])).toEqual([
      'message:ask',
      'Worked[tool:a]',
      'message:done',
      'Worked[tool:b]',
    ]);
    expect(outline([message('ask', 'user'), tool('a'), message('done', 'assistant'), tool('b', 'execute', 'failed')])).toEqual([
      'message:ask',
      'Worked[tool:a]',
      'message:done',
      'tool:b',
    ]);
  });

  it('handles tool calls before any text and emits nothing to fold when a turn has only prompt + answer', () => {
    expect(outline([tool('orphan'), message('hi', 'assistant')])).toEqual(['Worked[tool:orphan]', 'message:hi']);
    expect(outline([message('ask', 'user'), message('done', 'assistant')])).toEqual(['message:ask', 'message:done']);
  });

  it('formats durations cleanly', () => {
    expect(durationText(0)).toBe('0s');
    expect(durationText(45_000)).toBe('45s');
    expect(durationText(60_000)).toBe('1m');
    expect(durationText(137_000)).toBe('2m 17s');
    expect(durationText(3_600_000)).toBe('1h');
    expect(durationText(3_900_000)).toBe('1h 5m');
  });
});

/** Deterministic textual summary of `TimelineRow[]` for golden snapshot tests over recorded journals. */
function snapshotRows(rows: readonly TimelineRow[]): string {
  return rows.map((row): string => {
    switch (row.kind) {
      case 'message': {
        const text = row.entry.chunks
          .flatMap(({ kind, content }) => content.map((block) => `${kind === 'thought' ? '(thought) ' : ''}${block.type === 'text' ? block.text : `[${block.type}]`}`))
          .join(' ');
        return `${row.entry.role}${row.entry.steer ? ' (steer)' : ''}: ${text}`;
      }
      case 'work-log': {
        const head = row.mode === 'working'
          ? `work-log(working${row.activeStep ? `: ${row.activeStep}` : ''})`
          : `work-log(${row.mode}${row.took !== undefined ? ' timed' : ''}${row.summary ? ` · ${row.summary}` : ''}${row.failedCount ? ` · ${row.failedCount} failed` : ''})`;
        const steps = row.steps.map((step) => {
          if (step.kind === 'tool') return `  - tool[${step.normalized.category}] ${step.normalized.verb ? `${step.normalized.verb} ` : ''}${step.normalized.label}${step.normalized.failed ? ' (failed)' : ''}`;
          if (step.kind === 'thought') return `  - thought: ${step.summary ?? '(empty)'}`;
          if (step.kind === 'commentary') {
            const text = step.entry.chunks.flatMap(({ content }) => content.map((b) => b.type === 'text' ? b.text : `[${b.type}]`)).join('');
            return `  - commentary: ${text}`;
          }
          if (step.kind === 'subagent') return `  - subagent: ${step.entry.event}`;
          return `  - ${step.kind}`;
        });
        return [head, ...steps].join('\n');
      }
      case 'tool':
        return `tool[${row.normalized.category}]: ${row.normalized.verb ? `${row.normalized.verb} ` : ''}${row.normalized.label}`;
      case 'compaction':
        return `compaction(${row.entry.status})`;
      case 'diagnostic':
        return `diagnostic(${row.entry.severity}): ${row.entry.title}`;
      case 'elicitation':
        return `elicitation(${row.entry.status})`;
      case 'subagent':
        return `subagent(${row.entry.event})`;
      default:
        return row.kind;
    }
  }).join('\n');
}

describe('recorded journal timeline snapshots (WVE-268)', () => {
  for (const name of Object.keys(recordings).sort()) {
    it(`projects ${name} consistently live and replayed`, () => {
      const live = follow(recordings[name], 'live');
      const replayed = follow(recordings[name], 'replayed');
      const liveRows = deriveTimelineRows(live.entries, live.turn.status === 'running', { turnEnds: live.turnEnds, subagents: live.subagents });
      const replayedRows = deriveTimelineRows(replayed.entries, replayed.turn.status === 'running', { turnEnds: replayed.turnEnds, subagents: replayed.subagents });
      expect(snapshotRows(replayedRows)).toEqual(snapshotRows(liveRows));
      expect(snapshotRows(liveRows)).toMatchSnapshot();
    });
  }

  it('preserves chronological entry order across all recorded journals when every work-log is opened', () => {
    const collectIds = (row: TimelineRow): string[] =>
      row.kind === 'work-log' ? row.steps.map(({ id }) => id) : [row.id];
    for (const name of Object.keys(recordings)) {
      const transcript = follow(recordings[name], 'replayed');
      const rows = deriveTimelineRows(transcript.entries, false, { turnEnds: transcript.turnEnds, subagents: transcript.subagents });
      expect(rows.flatMap(collectIds).filter((id) => !id.endsWith(':work')), name)
        .toEqual(transcript.entries.map(({ id }) => id));
    }
  });
});
