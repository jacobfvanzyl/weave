import { describe, expect, it } from 'vitest';
import type { ElicitationSchema } from '@/chat/transcript-types';
import type { TranscriptMessage, TranscriptToolCall } from '../acp-transcript';
import {
  extractToolInput,
  formCompanions,
  normalizeToolCall,
  summarizeThought,
  summarizeToolCounts,
  thoughtHeading,
  titleWithoutVerb,
  toolCallSummaryText,
} from './index';

const makeTool = (overrides: Partial<TranscriptToolCall> = {}): TranscriptToolCall => ({
  id: 't1',
  kind: 'tool',
  toolCallId: 't1',
  title: 'Tool call',
  toolKind: 'other',
  status: 'completed',
  content: [],
  locations: [],
  ...overrides,
});

const makeThought = (...texts: string[]): TranscriptMessage => ({
  id: 'm1',
  kind: 'message',
  role: 'assistant',
  optimistic: false,
  chunks: texts.map((text) => ({ kind: 'thought', content: [{ type: 'text', text }] })),
});

describe('extractToolInput', () => {
  it('reads string commands and unwraps shell argvs', () => {
    expect(extractToolInput({ command: 'cargo test', cwd: '/repo' })).toEqual({ command: 'cargo test' });
    expect(extractToolInput({ command: ['/bin/zsh', '-lc', 'ls -la'] })).toEqual({ command: 'ls -la' });
    expect(extractToolInput({ command: ['git', 'status', '-sb'] })).toEqual({ command: 'git status -sb' });
    expect(extractToolInput({ cmd: 'bun run test' })).toEqual({ command: 'bun run test' });
  });

  it('reads paths, search patterns, URLs, and ignores malformed values', () => {
    expect(extractToolInput({ file_path: 'src/lib.rs' })).toEqual({ path: 'src/lib.rs' });
    expect(extractToolInput({ pattern: 'TODO', path: 'src' })).toEqual({ pattern: 'TODO', path: 'src' });
    expect(extractToolInput({ glob: '**/*.tsx' })).toEqual({ pattern: '**/*.tsx' });
    expect(extractToolInput({ url: 'https://example.com', query: 'acp' })).toEqual({ url: 'https://example.com', query: 'acp' });
    expect(extractToolInput({ command: 42, url: '  ', query: ['x'] })).toEqual({});
    expect(extractToolInput(undefined)).toEqual({});
    expect(extractToolInput(['not', 'an', 'object'])).toEqual({});
  });
});

describe('normalizeToolCall', () => {
  it('normalizes claude-agent-acp tool shapes', () => {
    const read = normalizeToolCall(makeTool({ title: 'Read `src/lib.rs`', toolKind: 'read' }));
    expect(read).toMatchObject({ category: 'read', verb: 'Read', label: 'src/lib.rs', monospace: false });
    expect(toolCallSummaryText(read)).toBe('Read src/lib.rs');

    const grep = normalizeToolCall(makeTool({
      title: 'Grep',
      toolKind: 'search',
      rawInput: { pattern: 'TranscriptEntry', path: 'app/src/chat' },
    }));
    expect(grep).toMatchObject({ category: 'search', verb: 'Search', label: 'TranscriptEntry', detail: 'in app/src/chat' });
    expect(toolCallSummaryText(grep)).toBe('Search TranscriptEntry in app/src/chat');

    const fetchCall = normalizeToolCall(makeTool({
      title: 'Fetch docs',
      toolKind: 'fetch',
      rawInput: { url: 'https://agentclientprotocol.com' },
    }));
    expect(fetchCall).toMatchObject({ category: 'fetch', verb: 'Fetch', label: 'https://agentclientprotocol.com' });
  });

  it('normalizes codex-acp argv commands and edit diffs', () => {
    const exec = normalizeToolCall(makeTool({
      title: 'Execute shell command',
      toolKind: 'execute',
      rawInput: { command: ['/bin/bash', '-lc', 'cargo test -p weave-host'] },
    }));
    expect(exec).toMatchObject({
      category: 'execute',
      verb: 'Run',
      label: 'cargo test -p weave-host',
      command: 'cargo test -p weave-host',
      monospace: true,
    });
    expect(toolCallSummaryText(exec)).toBe('Run cargo test -p weave-host');

    const edit = normalizeToolCall(makeTool({
      title: 'Apply patch',
      toolKind: 'edit',
      content: [{ type: 'diff', path: 'src/main.rs', oldText: 'a', newText: 'b' }],
    }));
    expect(edit).toMatchObject({ category: 'edit', verb: 'Edit', label: 'src/main.rs', hasDetails: true });
  });

  it('normalizes gemini-cli file paths and web search queries', () => {
    const read = normalizeToolCall(makeTool({
      title: 'read_file',
      toolKind: 'read',
      rawInput: { file_path: 'app/src/styles.css' },
    }));
    expect(read).toMatchObject({ category: 'read', verb: 'Read', label: 'app/src/styles.css' });

    const webSearch = normalizeToolCall(makeTool({
      title: 'google_web_search',
      toolKind: 'fetch',
      rawInput: { query: 'ACP session update' },
    }));
    expect(webSearch).toMatchObject({ category: 'fetch', verb: 'Search', label: 'ACP session update' });
  });

  it('falls back cleanly to ACP title without awkward double verbs when no convention matches', () => {
    const unknownExec = normalizeToolCall(makeTool({ title: 'Write b.txt', toolKind: 'execute' }));
    expect(unknownExec).toMatchObject({ category: 'execute', verb: undefined, label: 'Write b.txt', monospace: false });
    expect(toolCallSummaryText(unknownExec)).toBe('Write b.txt');

    const custom = normalizeToolCall(makeTool({ title: 'Check weather', toolKind: 'other' }));
    expect(custom).toMatchObject({ category: 'other', verb: undefined, label: 'Check weather' });

    expect(titleWithoutVerb('Reader', ['read'])).toEqual({ text: 'Reader', stripped: false });
    expect(titleWithoutVerb('Find `**/*.rs`', ['find'])).toEqual({ text: '**/*.rs', stripped: true });
  });

  it('summarizes tool counts by ACP category', () => {
    expect(summarizeToolCounts([])).toBeUndefined();
    expect(summarizeToolCounts([
      makeTool({ toolKind: 'execute' }),
      makeTool({ toolKind: 'execute' }),
      makeTool({ toolKind: 'edit' }),
      makeTool({ toolKind: 'read' }),
      makeTool({ toolKind: 'other' }),
    ])).toBe('2 commands, 1 edit, 1 read, 1 other');
    expect(summarizeToolCounts([makeTool({ toolKind: 'other' })])).toBe('1 tool call');
  });
});

describe('thought summarization', () => {
  it('prefers the latest **Heading** line from Codex reasoning summaries', () => {
    expect(thoughtHeading('**Planning**\nfirst\n**Inspecting the parser**\nmore')).toBe('Inspecting the parser');
    expect(thoughtHeading('no heading here')).toBeUndefined();
    expect(summarizeThought(makeThought('**Planning**\nstep 1', '**Running tests**\ndetails'))).toBe('Running tests');
  });

  it('falls back to the first meaningful line for generic ACP thoughts', () => {
    expect(summarizeThought(makeThought('\n- Check `app/src/chat/timeline.ts` first\nsecond line'))).toBe('Check app/src/chat/timeline.ts first');
    expect(summarizeThought(makeThought('   \n  '))).toBeUndefined();
  });
});

describe('elicitation conventions', () => {
  it('pairs Claude Other and Codex user_note fields with their choices', () => {
    const schema = {
      type: 'object',
      properties: {
        pick: { type: 'string', oneOf: [{ const: 'a', title: 'A' }] },
        many: { type: 'array', items: { anyOf: [{ const: 'a', title: 'A' }] } },
        pick_custom: { type: 'string', title: 'Other' },
        many_custom: { type: 'string', title: 'Other' },
        pick_note1: { type: 'string', _meta: { codex: { questionId: 'pick', role: 'user_note' } } },
        name_custom: { type: 'string', title: 'Other' },
      },
    } as unknown as ElicitationSchema;
    expect([...formCompanions(schema)]).toEqual([
      ['pick', { key: 'pick_custom', kind: 'replaces' }],
      ['many', { key: 'many_custom', kind: 'replaces' }],
    ]);
  });
});
