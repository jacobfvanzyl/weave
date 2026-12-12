import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { PromptImage } from '@/app/app-controller';
import { type AcpTranscriptEvent, createTranscript, reduceAcpEvent, reduceJournalEvent } from './acp-transcript';
import { createAcpShowcaseTranscript, createFinishedTurnsTranscript } from './acp-showcase';
import { ChatPane, type ChatPaneActions } from './chat-pane';
import { follow, recordings } from './fixtures/recordings';
import { urlCheck } from './pending-request';
import { scaledSize } from './prompt-images';
import { terminalText } from './terminal-text';

const photo: PromptImage = { mimeType: 'image/jpeg', data: '/9j/AA==', name: 'IMG_0001.jpg' };

vi.mock('./prompt-images', async (original) => ({
  ...await original<typeof import('./prompt-images')>(),
  promptImage: vi.fn(async () => photo),
}));

const actions = (): ChatPaneActions => ({
  send: vi.fn(),
  removeQueued: vi.fn(),
  cancelTurn: vi.fn(),
  respondToPermission: vi.fn(),
  respondToElicitation: vi.fn(),
  setMode: vi.fn(),
  setConfigOption: vi.fn(),
});

const transcript = (...events: AcpTranscriptEvent[]) => events.reduce(reduceAcpEvent, createTranscript('main'));

describe('the transcript', () => {
  it('says where another client\'s prompt came from, and marks steers', () => {
    render(<ChatPane model={transcript(
      { type: 'prompt', prompt: [{ type: 'text', text: 'From the other room' }], origin: "Jaco's iPad" },
      { type: 'prompt', prompt: [{ type: 'text', text: 'And this' }], steer: true, own: true },
    )} actions={actions()} />);
    expect(screen.getByText("From Jaco's iPad")).toBeInTheDocument();
    expect(screen.getByText('Steered into the turn')).toBeInTheDocument();
  });

  it('shows subagents as one-line rows that open their own work', async () => {
    const user = userEvent.setup();
    const openSubagent = vi.fn();
    const model = transcript(
      { type: 'session/update', update: { sessionUpdate: 'subagent_update', sessionId: 'main:robie', title: 'Robie', description: 'Counts files', state: { state: 'running' } } },
      { type: 'session/update', update: { sessionUpdate: 'session_message', messageId: 'm1', senderSessionId: 'main', recipientSessionId: 'main:robie', content: [{ type: 'text', text: 'Count them.' }] } },
      { type: 'session/update', threadId: 'main:robie', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'There are 12.' } } },
      { type: 'session/update', update: { sessionUpdate: 'subagent_update', sessionId: 'main:robie', state: { state: 'idle', stopReason: 'end_turn' } } },
    );
    render(<ChatPane model={model} actions={actions()} onOpenSubagent={openSubagent} />);
    const rows = screen.getAllByText((_, element) => element?.getAttribute('data-slot') === 'subagent-row');
    // What happened and to whom, without the description, the message or the reply.
    expect(rows.map((row) => row.textContent)).toEqual([
      'SpawnedRobie',
      'Sent input toRobie',
      'CompletedRobie',
    ]);
    await user.click(within(rows[2]).getByRole('button', { name: "Show Robie's work" }));
    expect(openSubagent).toHaveBeenCalledWith('main:robie');
  });

  it('shows a subagent\'s messages from its parent in its own transcript', () => {
    const model = transcript(
      { type: 'session/update', update: { sessionUpdate: 'subagent_update', sessionId: 'main:ada', title: 'Ada' } },
      { type: 'session/update', threadId: 'main:ada', update: { sessionUpdate: 'session_message', messageId: 'task', senderSessionId: 'main', recipientSessionId: 'main:ada', content: [{ type: 'text', text: 'Review it.' }] } },
    );
    render(<ChatPane model={model.subagents[0].transcript} root={model} readOnly actions={actions()} />);
    expect(screen.getByText('From')).toBeInTheDocument();
    expect(screen.getByText('Main')).toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
  });

  it('shows a command\'s output as text in its tool call once opened, and how it ended, but not its raw data', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={transcript(
      {
        type: 'session/update',
        update: {
          sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run make', kind: 'execute', status: 'failed',
          content: [{ type: 'terminal', terminalId: 'term-1' }], rawInput: { command: 'make' }, rawOutput: { exitCode: 2 },
        },
      },
      { type: 'terminal/output', terminalId: 'term-1', data: '\u001b[31merror\u001b[0m: it broke\r\n' },
      { type: 'terminal/exit', terminalId: 'term-1', status: { exitCode: 2 } },
    )} actions={actions()} />);
    // A lone call is a run of its own; it and the call are closed, even failed, until tapped.
    expect(screen.queryByLabelText('Terminal output')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /^Worked/ }));
    expect(screen.queryByLabelText('Terminal output')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Run make/ }));
    expect(screen.getByLabelText('Terminal output')).toHaveTextContent(/^error: it broke$/);
    expect(screen.getByText('Exited with code 2')).toBeInTheDocument();
    expect(screen.queryByText('Raw tool data')).not.toBeInTheDocument();
  });

  it('says how a turn ended when it didn\'t finish', () => {
    render(<ChatPane model={transcript({ type: 'turn/ended', stopReason: 'max_tokens' })} actions={actions()} />);
    expect(screen.getByText('Stopped: the agent reached its token limit')).toBeInTheDocument();
  });

  it('shows context compaction as a divider without its raw summary', () => {
    const { rerender } = render(<ChatPane model={transcript(
      { type: 'session/update', update: { sessionUpdate: 'compaction_update', compactionId: 'c-1', status: 'in_progress' } },
      { type: 'session/update', update: { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c-1', content: { type: 'text', text: '1. Primary Request and Intent' } } },
    )} actions={actions()} />);
    expect(screen.getByText('Compacting context')).toBeInTheDocument();
    expect(screen.queryByText('1. Primary Request and Intent')).not.toBeInTheDocument();

    rerender(<ChatPane model={transcript(
      { type: 'session/update', update: { sessionUpdate: 'compaction_update', compactionId: 'c-1', status: 'in_progress' } },
      { type: 'session/update', update: { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c-1', content: { type: 'text', text: '1. Primary Request and Intent' } } },
      { type: 'session/update', update: { sessionUpdate: 'compaction_update', compactionId: 'c-1', status: 'completed' } },
    )} actions={actions()} />);
    expect(screen.getByText('Context compacted')).toBeInTheDocument();
    expect(screen.queryByText('1. Primary Request and Intent')).not.toBeInTheDocument();

    rerender(<ChatPane model={transcript(
      { type: 'session/update', update: { sessionUpdate: 'compaction_update', compactionId: 'c-2', status: 'failed', error: 'model refused' } },
      { type: 'session/update', update: { sessionUpdate: 'compaction_update', compactionId: 'c-3', status: 'cancelled' } },
    )} actions={actions()} />);
    expect(screen.getByText('Context compaction failed — model refused')).toBeInTheDocument();
    expect(screen.getByText('Context compaction cancelled')).toBeInTheDocument();
  });
});

const permission = (toolCallId: string) => ({
  sessionId: 'main',
  toolCall: { toolCallId, title: `Write ${toolCallId}.txt` },
  options: [
    { optionId: 'allow', name: 'Allow', kind: 'allow_once' as const },
    { optionId: 'reject', name: 'Reject', kind: 'reject_once' as const },
  ],
});

const form = { mode: 'form' as const, sessionId: 'main', message: 'Who are you?', requestedSchema: { type: 'object' as const, required: ['name'], properties: { name: { type: 'string' as const, title: 'Name' } } } };

describe('runs of work', () => {
  const call = (toolCallId: string, kind: 'execute' | 'edit' = 'execute', status: 'completed' | 'failed' | 'in_progress' = 'completed'): AcpTranscriptEvent =>
    ({ type: 'session/update', update: { sessionUpdate: 'tool_call', toolCallId, title: `Step ${toolCallId}`, kind, status } });
  const said = (text: string): AcpTranscriptEvent =>
    ({ type: 'session/update', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } });

  it('folds tool calls in a row into one row, which opens to them', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={transcript(call('a'), call('b', 'execute', 'failed'), call('c', 'edit'), said('All done.'))} actions={actions()} />);
    const run = screen.getByRole('button', { name: /^Worked/ });
    expect(run).toHaveTextContent('Worked·2 commands, 1 edit1 failed');
    expect(screen.queryByText('Step a')).not.toBeInTheDocument();
    expect(screen.getByText('All done.')).toBeInTheDocument();
    await user.click(run);
    expect(screen.getAllByText(/^Step [abc]$/).map((step) => step.textContent)).toEqual(['Step a', 'Step b', 'Step c']);
  });

  it('says how long the work took, from the journal\'s times', () => {
    const journal: [AcpTranscriptEvent, number][] = [
      [{ type: 'prompt', prompt: [{ type: 'text', text: 'Go' }] }, 1_000],
      [call('a'), 4_000],
      [call('b'), 90_000],
      [{ type: 'session/update', update: { sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed' } }, 138_000],
      [said('Done.'), 139_000],
    ];
    const model = journal.reduce((transcript, [event, at]) => reduceJournalEvent(transcript, event, at), createTranscript('main'));
    render(<ChatPane model={model} actions={actions()} />);
    expect(screen.getByRole('button', { name: /^Worked for/ })).toHaveTextContent('Worked for 2m 18s·2 commands');
  });

  it('counts how long it has been working', () => {
    const model = reduceJournalEvent(
      reduceJournalEvent(createTranscript('main'), { type: 'prompt', prompt: [{ type: 'text', text: 'Go' }] }, Date.now() - 65_000),
      { type: 'turn/started' },
      Date.now() - 65_000,
    );
    render(<ChatPane model={model} actions={actions()} />);
    expect(screen.getByRole('button', { name: /^Working/ })).toHaveTextContent('Working1m 5s');
  });

  it('preserves a multi-line command at a permission decision and waits for an explicit choice', async () => {
    const handlers = actions();
    const user = userEvent.setup();
    const command = 'cd packages\n' + 'bun test fixtures/' + 'nested/'.repeat(20) + 'example.ts';
    const request = {
      ...permission('check'),
      toolCall: {
        toolCallId: 'check', title: 'Run checks', kind: 'execute' as const,
        rawInput: { command: ['/bin/zsh', '-lc', command] },
      },
    };
    render(<ChatPane model={transcript(
      { type: 'turn/started' }, { type: 'permission/requested', requestId: 'p-2', request },
    )} actions={handlers} />);
    const row = screen.getByText('Permission required').closest('[data-slot="tool-row"]')!;
    const label = within(row as HTMLElement).getByText((_, node) => node?.textContent === command);
    expect(label).toHaveClass('whitespace-pre-wrap', 'wrap-anywhere');
    expect(handlers.respondToPermission).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    expect(handlers.respondToPermission).toHaveBeenCalledWith('p-2', 'reject');
  });

  it('is the running turn\'s activity, with the step it\'s on, and never hides a request', async () => {
    const handlers = actions();
    const user = userEvent.setup();
    const { rerender } = render(<ChatPane model={transcript({ type: 'prompt', prompt: [{ type: 'text', text: 'Go' }], own: true }, { type: 'turn/started' })} actions={handlers} />);
    expect(screen.getByRole('button', { name: /^Working/ })).toBeDisabled();

    rerender(<ChatPane model={transcript(
      { type: 'prompt', prompt: [{ type: 'text', text: 'Go' }], own: true },
      { type: 'turn/started' },
      call('a'),
      call('b', 'execute', 'in_progress'),
      { type: 'permission/requested', requestId: 'p-1', request: permission('b') },
    )} actions={handlers} />);
    expect(screen.queryByRole('button', { name: /^Working/ })).not.toBeInTheDocument();
    expect(screen.getByText('Write b.txt')).toBeVisible();
    expect(screen.getByText('Permission required')).toBeVisible();
    expect(screen.queryByText('Step a')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Allow' }));
    expect(handlers.respondToPermission).toHaveBeenCalledWith('p-1', 'allow');
  });
});

describe('finished turns, folded to their final message (WVE-218, WVE-268)', () => {
  const prompt = '/narrate';
  const asked = "I'll read the parser and find where it loads its fixtures.";
  const commentary = "It reads them from the old path. I'll point it at tests/fixtures and run the tests.";
  const answer = 'Done: the parser reads its fixtures from tests/fixtures, and the tests pass.';
  const worked = /^Worked for \d+s/;
  const turnEnded = ({ event }: { event: { kind: string } }) => event.kind === 'turnEnded';

  /** What shows between the turn's prompt and its final message: messages and flat tool rows. */
  const work = () => Array.from(document.querySelectorAll('[data-slot="message-scroller-content"] [data-slot="tool-row"], [data-slot="message-scroller-content"] [data-slot="bubble-content"]'))
    .map((element) => element.getAttribute('data-slot') === 'tool-row' ? `tool:${element.textContent}` : element.textContent)
    .filter((row) => !row?.startsWith(prompt) && !row?.startsWith(answer));

  it('shows its prompt, a flat work-log row saying how long it worked, and its final message', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} />);
    expect(screen.getByText(prompt)).toBeInTheDocument();
    expect(screen.getByText(answer)).toBeInTheDocument();
    const row = screen.getByRole('button', { name: worked });
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(row.closest('[data-slot="work-log"]')).toBeInTheDocument();
    expect(work()).toEqual([]);
    expect(screen.queryByText(asked)).not.toBeInTheDocument();

    // Open: one click shows the flat chronological trace directly — no nested work cards.
    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(work()).toEqual([
      asked,
      'tool:Readsrc/parser.rs',
      'tool:Searchfixtures/',
      commentary,
      'tool:Editsrc/parser.rs',
      'tool:Runcargo test -p parser',
    ]);
    expect(screen.getByText(prompt).compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByText(commentary).compareDocumentPosition(screen.getByText(answer)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    await user.click(row);
    expect(row).toHaveAttribute('aria-expanded', 'false');
    expect(work()).toEqual([]);
  });

  it('opens and closes from the keyboard', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} readOnly />);
    const row = screen.getByRole('button', { name: worked });
    row.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByText(asked)).toBeInTheDocument();
    await user.keyboard(' ');
    expect(screen.queryByText(asked)).not.toBeInTheDocument();
  });

  it('shows a running turn open, and folds it when it ends', () => {
    const running = follow(recordings.narrate, 'live', turnEnded);
    expect(running.turn.status).toBe('running');
    const { rerender } = render(<ChatPane model={running} actions={actions()} />);
    expect(screen.getByText(asked)).toBeInTheDocument();
    expect(screen.getByText(commentary)).toBeInTheDocument();

    rerender(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} />);
    expect(screen.getByRole('button', { name: worked })).toHaveAttribute('aria-expanded', 'false');
    expect(work()).toEqual([]);
    expect(screen.getByText(answer)).toBeInTheDocument();
  });

  it('folds the same when the journal is replayed', () => {
    render(<ChatPane model={follow(recordings.narrate, 'replayed')} actions={actions()} />);
    expect(screen.getByRole('button', { name: worked })).toBeInTheDocument();
    expect(work()).toEqual([]);
    expect(screen.getByText(answer)).toBeInTheDocument();
  });

  it('keeps a steer in sight, with the work after it under a row of its own', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={follow(recordings['narrate-steer'], 'live')} actions={actions()} />);
    const steer = screen.getByText('And check the lexer too.');
    const continued = screen.getByRole('button', { name: /^Continued for \d+s/ });
    expect(screen.getByRole('button', { name: worked }).compareDocumentPosition(steer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(steer.compareDocumentPosition(continued) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(work()).toEqual(['And check the lexer too.']);
    await user.click(continued);
    expect(work()).toEqual([
      'And check the lexer too.',
      'tool:SearchAnd check the lexer too.',
      'tool:Searchfixtures/',
      commentary,
      'tool:Editsrc/parser.rs',
      'tool:Runcargo test -p parser',
    ]);
  });

  it('says the person stopped a cancelled turn', () => {
    render(<ChatPane model={follow(recordings['narrate-cancel'], 'live')} actions={actions()} />);
    expect(screen.getByRole('button', { name: /^You stopped after \d+s/ })).toBeInTheDocument();
    expect(screen.getByText(commentary)).toBeInTheDocument();
    expect(screen.getByText('Turn cancelled')).toBeInTheDocument();
  });

  it('leaves a failed turn open', () => {
    render(<ChatPane model={follow(recordings['narrate-fail'], 'live')} actions={actions()} />);
    expect(screen.getByText(asked)).toBeInTheDocument();
    expect(screen.getByText(commentary)).toBeInTheDocument();
    expect(screen.getByText(/^Turn failed/)).toBeInTheDocument();
  });

  it('shows the mock scenarios\' earlier turns folded, and a running turn open', () => {
    const model = createAcpShowcaseTranscript(createFinishedTurnsTranscript('showcase', 1_000_000));
    const { rerender } = render(<ChatPane model={model} actions={actions()} />);
    const logLabels = () => Array.from(document.querySelectorAll('[data-slot="work-log"] > button > span:first-of-type'))
      .map(({ textContent }) => textContent);
    expect(logLabels()).toEqual(
      ['Worked for 2m 17s', 'Worked for 57s', 'Continued for 40s', 'You stopped after 1m 5s', 'Worked', 'You stopped the turn'],
    );
    rerender(<ChatPane model={reduceAcpEvent(model, { type: 'turn/started' })} actions={actions()} />);
    expect(logLabels().slice(0, 5)).toEqual(['Worked for 2m 17s', 'Worked for 57s', 'Continued for 40s', 'You stopped after 1m 5s', 'Worked']);
  });

  it('stays open while the thread is on screen, and folds again when it\'s shown again', async () => {
    const user = userEvent.setup();
    const { rerender, unmount } = render(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} />);
    await user.click(screen.getByRole('button', { name: worked }));
    // The transcript made again, as each update makes it.
    rerender(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} />);
    expect(screen.getByRole('button', { name: worked })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(asked)).toBeInTheDocument();
    // Another thread in the same pane has its own.
    rerender(<ChatPane model={{ ...follow(recordings.narrate, 'live'), threadId: 'another' }} actions={actions()} />);
    expect(screen.getByRole('button', { name: worked })).toHaveAttribute('aria-expanded', 'false');
    unmount();

    render(<ChatPane model={follow(recordings.narrate, 'live')} actions={actions()} />);
    expect(screen.getByRole('button', { name: worked })).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(asked)).not.toBeInTheDocument();
  });
});

describe('pending requests', () => {
  it('says how each permission request ended', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={transcript(
      { type: 'permission/requested', requestId: 'p-1', request: permission('a') },
      { type: 'permission/resolved', requestId: 'p-1', optionId: 'allow' },
      { type: 'permission/requested', requestId: 'p-2', request: permission('b') },
      { type: 'request/resolved', requestId: 'p-2', status: 'elsewhere' },
      { type: 'permission/requested', requestId: 'p-3', request: permission('c') },
      { type: 'request/resolved', requestId: 'p-3', status: 'withdrawn' },
      { type: 'permission/requested', requestId: 'p-4', request: permission('d') },
      { type: 'request/resolved', requestId: 'p-4', status: 'cancelled' },
    )} actions={actions()} />);
    // Four tool calls in a row are one run of work.
    await user.click(screen.getByRole('button', { name: /^Worked/ }));
    expect(screen.getByText('You chose Allow')).toBeInTheDocument();
    expect(screen.getByText('Answered on another client')).toBeInTheDocument();
    expect(screen.getByText('The agent withdrew its request')).toBeInTheDocument();
    expect(screen.getByText('The turn ended before it was answered')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Allow' })).not.toBeInTheDocument();
  });

  it('declines or cancels a form, and keeps it read-only once answered', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const { rerender } = render(<ChatPane model={transcript({ type: 'elicitation/requested', requestId: 'e-1', request: form })} actions={handlers} />);
    await user.click(screen.getByRole('button', { name: 'Decline' }));
    expect(handlers.respondToElicitation).toHaveBeenCalledWith('e-1', { action: 'decline' });
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(handlers.respondToElicitation).toHaveBeenCalledWith('e-1', { action: 'cancel' });

    rerender(<ChatPane model={transcript(
      { type: 'elicitation/requested', requestId: 'e-1', request: form },
      { type: 'elicitation/resolved', requestId: 'e-1', response: { action: 'accept', content: { name: 'Ada' } } },
    )} actions={handlers} />);
    expect(screen.getByText('You sent your answers')).toBeInTheDocument();
    expect(screen.getByLabelText('Name')).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Submit' })).not.toBeInTheDocument();
  });

  it('warns about a URL elicitation\'s page, and opens only web pages', () => {
    expect(urlCheck('https://example.com/a')).toEqual({ host: 'example.com', warnings: [] });
    expect(urlCheck('http://user:pw@10.0.0.1/a').warnings).toEqual([
      'Not encrypted: uses http.',
      'The host is a bare IP address.',
      'The URL embeds credentials before the host.',
    ]);
    expect(urlCheck('https://exаmple.com/').warnings).toEqual(['The host uses Punycode; it may imitate another site.']);
    expect(urlCheck('javascript:alert(1)')).toEqual({ warnings: ['Only web pages open from here; this uses javascript.'] });
    expect(urlCheck('not a url')).toEqual({ warnings: ['This is not a valid URL.'] });

    render(<ChatPane model={transcript({
      type: 'elicitation/requested',
      requestId: 'e-1',
      request: { mode: 'url', sessionId: 'main', elicitationId: 'x', url: 'weave://pair?code=1', message: 'Pair' },
    })} actions={actions()} />);
    expect(screen.getByText('weave://pair?code=1')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Open in browser' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Decline' })).toBeInTheDocument();
  });

  it('shows a client tool call another client runs, with nothing to answer', () => {
    const { rerender } = render(<ChatPane model={transcript(
      { type: 'clientTool/requested', requestId: 'c-1', tool: 'clipboard_write', runner: 'the TUI' },
    )} actions={actions()} />);
    const row = screen.getByText('Waiting for the TUI to run clipboard_write').parentElement!;
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    rerender(<ChatPane model={transcript(
      { type: 'clientTool/requested', requestId: 'c-1', tool: 'clipboard_write', runner: 'the TUI' },
      { type: 'request/resolved', requestId: 'c-1', status: 'elsewhere' },
    )} actions={actions()} />);
    expect(screen.getByText('The TUI ran clipboard_write')).toBeInTheDocument();
  });
});

describe('the composer', () => {
  it('offers the agent\'s commands for a draft starting with /', async () => {
    const user = userEvent.setup();
    render(<ChatPane model={transcript({ type: 'session/update', update: { sessionUpdate: 'available_commands_update', availableCommands: [
      { name: 'plan', description: 'Make a plan' },
      { name: 'review', description: 'Review the change' },
    ] } })} actions={actions()} />);
    const composer = screen.getByRole('textbox', { name: 'Message agent' });
    await user.type(composer, '/pl');
    const commands = screen.getByRole('listbox', { name: 'Agent commands' });
    expect(within(commands).getAllByRole('option').map((item) => item.textContent)).toEqual(['/planMake a plan']);
    await user.click(within(commands).getByRole('option', { name: /\/plan/ }));
    expect(composer).toHaveValue('/plan ');
    expect(screen.queryByRole('listbox', { name: 'Agent commands' })).not.toBeInTheDocument();
  });

  it('attaches photos only for an agent that takes images, and sends them with the message', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const { rerender } = render(<ChatPane model={createTranscript('s')} actions={handlers} />);
    expect(screen.queryByRole('button', { name: 'Attach photos' })).not.toBeInTheDocument();
    rerender(<ChatPane model={createTranscript('s')} actions={handlers} canAttachImages />);
    await user.upload(screen.getByLabelText('Photos to attach'), new File(['x'], 'IMG_0001.HEIC', { type: 'image/heic' }));
    expect(within(screen.getByRole('list', { name: 'Attached photos' })).getByRole('img', { name: 'IMG_0001.jpg' })).toBeInTheDocument();
    await user.type(screen.getByRole('textbox', { name: 'Message agent' }), 'What is this?');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(handlers.send).toHaveBeenCalledWith('What is this?', [photo]);
    expect(screen.queryByRole('list', { name: 'Attached photos' })).not.toBeInTheDocument();
  });

  it('shows a steer on its way, which can\'t be removed', () => {
    render(<ChatPane model={createTranscript('s')} actions={actions()} queued={[
      { id: 'a', text: 'Steer this', steering: true },
      { id: 'b', text: 'Then this' },
    ]} />);
    const queued = screen.getByRole('list', { name: 'Queued messages' });
    expect(within(queued).getAllByRole('listitem').map((item) => item.textContent)).toEqual(['SteeringSteer this', 'QueuedThen this']);
    expect(within(queued).getAllByRole('button').map((button) => button.getAttribute('aria-label'))).toEqual(['Remove queued message: Then this']);
  });
});

describe('terminal text', () => {
  it('drops escape sequences and keeps what carriage returns leave', () => {
    expect(terminalText('\u001b]0;title\u0007\u001b[1;32mok\u001b[0m\n10%\r55%\r100%\nab\rX\n')).toBe('ok\n100%\nXb\n');
  });
});

describe('photos for a prompt', () => {
  it('scale down to fit, and never up', () => {
    expect(scaledSize(4032, 3024)).toEqual({ width: 2048, height: 1536 });
    expect(scaledSize(800, 600)).toEqual({ width: 800, height: 600 });
  });
});
