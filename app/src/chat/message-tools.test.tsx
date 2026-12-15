import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import { platform } from '@/app/platform';
import { createTranscript, type AcpTranscript, type TranscriptMessage } from './acp-transcript';
import { ChatPane, type ChatPaneActions } from './chat-pane';
import { discardComposerDraft } from './composer-drafts';
import { messageText, quoteMessage } from './message-text';
import { findMessages } from './thread-find';
import { conversationMarkdown } from './thread-outline';
import { deriveTimelineRows } from './timeline';

const actions = (): ChatPaneActions => ({
  send: vi.fn(),
  setDraftText: vi.fn(),
  cancelTurn: vi.fn(),
  respondToPermission: vi.fn(),
  respondToElicitation: vi.fn(),
  setMode: vi.fn(),
  setConfigOption: vi.fn(),
});

const message = (id: string, role: TranscriptMessage['role'], text: string): TranscriptMessage => ({
  id, role, kind: 'message', optimistic: false, chunks: [{ kind: 'message', content: [{ type: 'text', text }] }],
});

const history = (name = 'find-test'): AcpTranscript => ({
  ...createTranscript(name),
  entries: [
    { ...message('question', 'user', 'Check fixtures.'), startedAt: 1_700_000_000_000 },
    message('intermediate', 'assistant', 'Checking the first **fixture**.'),
    { id: 'tool', kind: 'tool', toolCallId: 'tool', title: 'Read fixture', toolKind: 'read', status: 'completed', content: [], locations: [], rawInput: 'untrusted' },
    message('answer', 'assistant', 'The **fixture** and fixture list are ready.'),
  ],
});

const field = () => screen.getByRole('textbox', { name: 'Find in thread' });
const composer = () => screen.getByRole('textbox', { name: 'Message agent' });
const copy = () => screen.getAllByRole('button', { name: 'Copy message' });
const find = () => act(() => { expect(runCommand('thread.find')).toBe(true); });
const selectContents = (element: Element) => act(() => {
  const range = document.createRange();
  range.selectNodeContents(element);
  document.getSelection()?.removeAllRanges();
  document.getSelection()?.addRange(range);
  fireEvent(document, new Event('selectionchange'));
});

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  vi.restoreAllMocks();
  discardComposerDraft('find-test');
});

describe('the source of message actions and Find', () => {
  it('preserves Markdown across streamed text blocks and excludes thoughts and attachment data', () => {
    const mixed: TranscriptMessage = {
      ...message('mixed', 'assistant', ''),
      chunks: [
        { kind: 'thought', content: [{ type: 'text', text: 'private' }] },
        { kind: 'message', content: [
          { type: 'text', text: '**st' }, { type: 'text', text: 'ream**' },
          { type: 'image', data: 'ZG9n', mimeType: 'image/jpeg' },
          { type: 'text', text: 'after' },
          { type: 'resource', resource: { uri: 'file:///path', text: 'attachment' } },
        ] },
        { kind: 'message', content: [{ type: 'text', text: 'next' }] },
      ],
    };
    expect(messageText(mixed)).toBe('**stream**\n\nafter\n\nnext');
    expect(quoteMessage('one\r\n\r\ntwo')).toBe('> one\n>\n> two\n\n');
    const rows = deriveTimelineRows([mixed], false);
    expect(conversationMarkdown(rows)).toBe(`## Assistant\n\n${messageText(mixed)}`);
    expect(findMessages(rows, '**STREAM**').count).toBe(1);
    for (const query of ['private', 'ZG9n', 'attachment', 'file://', '']) expect(findMessages(rows, query).count).toBe(0);
  });

  it('matches each occurrence literally in message order, including folded commentary, never tools', () => {
    const rows = deriveTimelineRows(history().entries, false);
    expect(conversationMarkdown(rows)).toBe('## You\n\nCheck fixtures.\n\n## Assistant\n\nThe **fixture** and fixture list are ready.');
    expect(findMessages(rows, 'Fixture').count).toBe(4);
    expect([0, 1, 2, 3].map((index) => {
      const { messageId, occurrence } = findMessages(rows, 'Fixture', index).current!;
      return [messageId, occurrence];
    })).toEqual([
      ['question', 0], ['intermediate', 0], ['answer', 0], ['answer', 1],
    ]);
    expect(findMessages(rows, '.*').count).toBe(0);
    expect(findMessages(rows, 'untrusted').count).toBe(0);
    expect(findMessages(rows, '**').count).toBe(4);
  });

  it('finds repeated rendered phrases across styles, tabs, CRLF and footnotes while preserving source offsets', () => {
    const text = 'Café **au**   lait\r\n\r\nCafé au lait[^1]\n\n[^1]: Café\t_au_\r\n    lait';
    const rows = deriveTimelineRows([message('recipe', 'assistant', text)], false);
    const offsets = [...text.matchAll(/Café/g)].map(({ index }) => index);
    for (const [index, offset] of offsets.entries()) {
      expect(findMessages(rows, 'CAFÉ au lait', index)).toMatchObject({
        count: 3, position: index, current: { offset, occurrence: index, occurrences: 3 },
      });
    }
    expect(findMessages(rows, 'cafe au lait').count).toBe(0);
    expect(findMessages(rows, 'Footnotes').count).toBe(0);
    expect(findMessages(rows, 'au**').count).toBe(1);
    expect(findMessages(deriveTimelineRows([message('raw', 'user', text)], false), 'Café au lait').count).toBe(1);
    const code = deriveTimelineRows([message('code', 'assistant', '~~~md\n**ca**fé\n~~~')], false);
    expect(findMessages(code, 'café').count).toBe(0);
  });

  it('retains the exact source position even for hidden link destinations, and clamps an obsolete index', () => {
    const text = '[case](https://case.test) Case';
    const rows = deriveTimelineRows([message('link', 'assistant', text)], false);
    expect(findMessages(rows, 'case', 1)).toMatchObject({
      count: 3, position: 1, current: { offset: text.indexOf('case.test'), match: 'case', occurrence: 1, occurrences: 3 },
    });
    expect(findMessages(rows, 'case', 12)).toMatchObject({
      count: 3, position: 2, current: { offset: text.lastIndexOf('Case'), match: 'Case', occurrence: 2 },
    });
  });
});

describe('message actions', () => {
  it('keeps the authored layout, numbering and literal syntax in a prompt, including after replay', () => {
    const text = 'Review this.\n  Keep this line.\n\n3. Start\n9. Finish\n\n~single~ <kbd>Enter</kbd> $x^2$';
    const model = { ...createTranscript('find-test'), entries: [message('question', 'user', text)] };
    const view = render(<ChatPane model={model} actions={actions()} />);
    const prompt = () => view.container.querySelector('[data-slot="bubble-content"]');
    expect(prompt()?.textContent).toBe(text);
    view.rerender(<ChatPane key="reopened" model={model} actions={actions()} />);
    expect(prompt()?.textContent).toBe(text);
  });

  it('round trips plain path references into another draft without copying attachment data or sending', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const prompt = 'Check @client/app.ts and @"New folder/today.md"\n  Keep the paths.';
    const question = message('prompt', 'user', prompt);
    question.chunks[0].content.push({ type: 'image', mimeType: 'image/png', data: 'AAE=' });
    const source = { ...createTranscript('source'), entries: [question] };
    const view = render(<ChatPane model={source} actions={handlers} readOnly />);
    await user.click(copy()[0]);
    expect(write).toHaveBeenCalledWith(prompt);
    view.rerender(<ChatPane key="target" model={history()} actions={handlers} />);
    await user.type(composer(), 'Already here. ');
    await user.paste(write.mock.calls[0][0]);
    expect(composer()).toHaveValue('Already here. ' + prompt);
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('navigates by author and then by the headings of their reply within the Thread', () => {
    const model = { ...createTranscript('find-test'), entries: [
      message('question', 'user', 'Recap'), message('reply', 'assistant', '# Results\n\n### Details'),
    ] };
    render(<ChatPane model={model} actions={actions()} />);
    expect(screen.getByRole('heading', { name: 'You', level: 3 })).toBeInTheDocument();
    const reply = within(screen.getByRole('article', { name: 'Assistant' }));
    expect(reply.getByRole('heading', { name: 'Assistant', level: 3 })).toBeInTheDocument();
    expect(reply.getByRole('heading', { name: 'Results', level: 4 })).toBeInTheDocument();
    expect(reply.getByRole('heading', { name: 'Details', level: 6 })).toBeInTheDocument();
  });

  it('copies source Markdown via the device, reports both outcomes and shows journal time', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValueOnce().mockRejectedValueOnce(new Error('denied'));
    const { container } = render(<ChatPane model={history()} actions={actions()} />);
    expect(container.querySelector('time')).toHaveAttribute('datetime', '2023-11-14T22:13:20.000Z');
    await user.click(copy()[1]);
    expect(write).toHaveBeenCalledWith('The **fixture** and fixture list are ready.');
    expect(screen.getByText('Copied')).toBeInTheDocument();
    await user.click(copy()[1]);
    expect(screen.getByText('Couldn’t copy')).toBeInTheDocument();
  });

  it('adds quotes or earlier prompts to the end of a draft and leaves it unsent', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    render(<ChatPane model={history()} actions={handlers} />);
    await user.type(composer(), 'Already here');
    await user.click(screen.getByRole('button', { name: 'Quote in reply' }));
    const quoted = 'Already here\n\n> The **fixture** and fixture list are ready.\n\n';
    expect(composer()).toHaveValue(quoted);
    expect(composer()).toHaveFocus();
    await user.click(screen.getByRole('button', { name: 'Reuse prompt' }));
    expect(composer()).toHaveValue(quoted + 'Check fixtures.');
    expect(handlers.setDraftText).toHaveBeenLastCalledWith('find-test', quoted + 'Check fixtures.');
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('omits actions for image-only messages, and keeps read-only transcripts copyable', () => {
    const model = history();
    model.entries.push({ ...message('image', 'user', ''), chunks: [{ kind: 'message', content: [{ type: 'image', mimeType: 'image/png', data: 'AAE=' }] }] });
    render(<ChatPane model={model} actions={actions()} readOnly />);
    expect(copy()).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Reuse prompt|Quote in reply/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
    selectContents(screen.getByText('fixture'));
    expect(screen.queryByRole('button', { name: 'Quote selection' })).not.toBeInTheDocument();
  });

  it('offers the selected passage only in its own pane and ignores text selected across entries', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const { container } = render(<>
      <ChatPane model={history()} actions={handlers} />
      <ChatPane model={createTranscript('other')} actions={actions()} focused={false} />
    </>);
    const quote = () => screen.queryByRole('button', { name: 'Quote selection' });
    selectContents(container.querySelector('[data-slot="message-scroller-content"]')!);
    expect(quote()).not.toBeInTheDocument();
    selectContents(screen.getByText('fixture'));
    await user.click(quote()!);
    expect(screen.getAllByRole('textbox', { name: 'Message agent' })[0]).toHaveValue('> **fixture**\n\n');
    expect(screen.getAllByRole('textbox', { name: 'Message agent' })[1]).toHaveValue('');
    expect(quote()).not.toBeInTheDocument();
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('copies selected Markdown across paragraphs, links and a list without renderer controls, even when read-only', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockRejectedValueOnce(new Error('denied')).mockResolvedValue();
    const answer = 'See **the result** and [the docs](https://example.com/docs).\n\n3. Check `status`\n4. Read *carefully*';
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', answer)] };
    const { container } = render(<ChatPane model={model} actions={actions()} readOnly />);
    const first = screen.getByText('the result').firstChild!;
    const last = screen.getByText('carefully').firstChild!;
    act(() => {
      const range = document.createRange();
      range.setStart(first, 4);
      range.setEnd(last, 4);
      document.getSelection()?.addRange(range);
      fireEvent(document, new Event('selectionchange'));
    });
    const button = () => within(container).getByRole('button', { name: 'Copy selection as Markdown' });
    expect(screen.queryByRole('button', { name: 'Comment on selection' })).toBeNull();
    await user.click(button());
    expect(await screen.findByText('Couldn’t copy')).toBeVisible();
    expect(document.getSelection()?.isCollapsed).toBe(false);
    await user.click(button());
    expect(write).toHaveBeenLastCalledWith('**result** and [the docs](https://example.com/docs).\n\n3. Check `status`\n4. Read *care*');
    expect(await screen.findByText('Copied')).toBeVisible();
  });

  it('copies a selected table cell or passage with only its referenced footnotes and no toolbar or backlinks', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const text = '| Device | Result |\n|---|---|\n| Mac | **Done** |\n\nDetails.[^a] Again.[^a]\n\nOther.[^b]\n\n[^a]: On the **Mac**.\n\n[^b]: Not selected.';
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', text)] };
    const { container } = render(<ChatPane model={model} actions={actions()} />);
    const copy = () => user.click(screen.getByRole('button', { name: 'Copy selection as Markdown' }));
    selectContents(screen.getByText('Done'));
    await copy();
    expect(write).toHaveBeenLastCalledWith('**Done**');
    selectContents(screen.getByText(/Details\./).closest('p')!);
    await copy();
    expect(write).toHaveBeenLastCalledWith('Details.[^a] Again.[^a]\n\n[^a]: On the **Mac**.');
    selectContents(container.querySelector('table')!);
    await copy();
    expect(write).toHaveBeenLastCalledWith('| Device | Result |\n| --- | --- |\n| Mac | **Done** |');
  });

  it('restores a rejected comment-only draft and confirms before discarding the comment', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    handlers.send = vi.fn().mockRejectedValueOnce(new Error('no connection'));
    render(<ChatPane model={history()} actions={handlers} />);
    selectContents(screen.getByText('fixture', { selector: 'strong' }));
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.keyboard('Why?{Escape}');
    expect(composer()).toHaveFocus();
    expect(handlers.send).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(handlers.send).toHaveBeenCalledWith('> **fixture**\n\nWhy?');
    expect(screen.getByText('Why?')).toBeInTheDocument();
    const remove = () => user.click(screen.getByRole('button', { name: 'Remove citation' }));
    await remove();
    await user.click(screen.getByRole('button', { name: 'Keep comment' }));
    expect(screen.getByText('Why?')).toBeInTheDocument();
    await remove();
    await user.click(screen.getByRole('button', { name: 'Discard comment' }));
    expect(screen.queryByRole('list', { name: 'Citations' })).toBeNull();
    expect(handlers.setDraftText).toHaveBeenLastCalledWith('find-test', '');
    expect(handlers.send).toHaveBeenCalledTimes(1);
  });

  it('restores the cited Markdown preview after replay even when another fence has the same words', async () => {
    const user = userEvent.setup();
    const text = ['first.md', 'second.md'].map((file) => '```md ' + file + '\n# Summary\n\nA **shared passage**.\n```').join('\n\n');
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', text)] };
    const handlers = actions();
    const view = render(<ChatPane model={model} actions={handlers} />);
    const previews = () => screen.getAllByRole('button', { name: 'Preview Markdown' });
    await user.click(previews()[1]);
    selectContents(screen.getByText('shared passage', { selector: 'strong' }));
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.keyboard('Review this.{Enter}');
    view.rerender(<ChatPane key="replay" model={model} actions={handlers} />);
    expect(previews()[1]).toHaveAttribute('aria-pressed', 'false');
    await user.click(screen.getByRole('button', { name: 'Jump to source' }));
    expect(previews()[0]).toHaveAttribute('aria-pressed', 'false');
    expect(previews()[1]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('shared passage', { selector: 'strong' }).closest('[data-citation-current]')).toHaveFocus();
    expect(screen.queryByText(/no longer available/)).toBeNull();
  });

  it('reveals only the closed disclosure containing the cited sentence', async () => {
    const user = userEvent.setup();
    const text = ['One', 'Two'].map((title) => '<details>\n<summary>' + title + '</summary>\n\nThe **same** text.\n\n</details>').join('\n\n');
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', text)] };
    const view = render(<ChatPane model={model} actions={actions()} />);
    const [first, second] = view.container.querySelectorAll('details');
    await user.click(within(second).getByText('Two'));
    selectContents(within(second).getByText('same'));
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.keyboard('Second one.{Enter}');
    await user.click(within(second).getByText('Two'));
    expect(second.open).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Jump to source' }));
    expect(first.open).toBe(false);
    expect(second.open).toBe(true);
    expect(second.closest('[data-citation-current]')).toHaveFocus();
  });

  it('jumps back into the right folded passage and reports a missing source without guessing', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const view = render(<ChatPane model={history()} actions={handlers} />);
    const work = () => screen.getByRole('button', { name: /Worked/ });
    const jump = () => user.click(screen.getByRole('button', { name: 'Jump to source' }));
    await user.click(work());
    selectContents(screen.getByText(/Checking the first/).querySelector('strong')!);
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    await user.keyboard('Read it again.{Enter}');
    view.rerender(<ChatPane key="replay" model={history()} actions={handlers} />);
    expect(work()).toHaveAttribute('aria-expanded', 'false');
    await jump();
    expect(work()).toHaveAttribute('aria-expanded', 'true');
    const target = view.container.querySelector('[data-citation-current]');
    expect(target).toHaveAttribute('data-transcript-entry', 'intermediate');
    expect(target).toHaveFocus();
    await user.click(work());
    expect(work()).toHaveAttribute('aria-expanded', 'false');
    const model = history();
    model.entries = model.entries.filter(({ id }) => id !== 'intermediate');
    view.rerender(<ChatPane key="partial-replay" model={model} actions={handlers} />);
    await jump();
    expect(screen.getByText('The cited passage is no longer available.')).toBeInTheDocument();
    expect(view.container.querySelector('[data-citation-current]')).toBeNull();
    expect(screen.getByText('Read it again.')).toBeInTheDocument();
    expect(handlers.send).not.toHaveBeenCalled();
  });

  it('tracks the same passage when a streamed message splits into commentary and a final answer', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const model = history();
    const reply: TranscriptMessage = {
      ...message('mixed', 'assistant', ''),
      chunks: [
        { kind: 'message', content: [{ type: 'text', text: 'The **first** check.' }] },
        { kind: 'thought', content: [{ type: 'text', text: 'Private.' }] },
        { kind: 'message', content: [{ type: 'text', text: 'The **last** check.' }] },
      ],
    };
    model.entries = [model.entries[0], reply];
    const view = render(<ChatPane model={{ ...model, turn: { status: 'running' } }} actions={handlers} />);
    for (const phrase of ['first', 'last']) {
      selectContents(screen.getByText(phrase, { selector: 'strong' }));
      await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
      await user.keyboard('Source?{Enter}');
    }
    view.rerender(<ChatPane key="cold" model={model} actions={handlers} />);
    const [first, last] = screen.getAllByRole('button', { name: 'Jump to source' });
    await user.click(first);
    expect(view.container.querySelector('[data-citation-current]')).toHaveTextContent('The first check.');
    await user.click(last);
    expect(view.container.querySelector('[data-citation-current]')).toHaveTextContent('The last check.');
    expect(handlers.setDraftText).toHaveBeenLastCalledWith('find-test', '> **first**\n\nSource?\n\n> **last**\n\nSource?');
  });

  it('preserves the selection on clipboard failure and limits comments without disabling copy or quote', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockRejectedValueOnce(new Error('clipboard denied')).mockResolvedValue();
    const long = 'A'.repeat(8_001);
    const text = 'A short answer.\n\n' + long;
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', text)] };
    render(<ChatPane model={model} actions={actions()} />);
    const copy = () => user.click(screen.getByRole('button', { name: 'Copy selection as Markdown' }));
    selectContents(screen.getByText(long));
    expect(screen.getByRole('button', { name: 'Selection is too long to cite' })).toBeDisabled();
    await copy();
    expect(await screen.findByText('Couldn’t copy')).toBeVisible();
    expect(document.getSelection()?.toString()).toBe(long);
    await copy();
    expect(write).toHaveBeenLastCalledWith(long);
    selectContents(screen.getByText('A short answer.'));
    expect(screen.getByRole('button', { name: 'Comment on selection' })).toBeEnabled();
    expect(screen.queryByText('Copied')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Quote selection' }));
    expect(composer()).toHaveValue('> A short answer.\n\n');
  });

  it('keeps a comment in the originating draft across folding and replay, and sends only its Markdown', async () => {
    const user = userEvent.setup();
    const handlers = actions();
    const view = render(<ChatPane model={history()} actions={handlers} />);
    const work = () => screen.getByRole('button', { name: /Worked/ });
    const note = () => screen.getByRole('textbox', { name: 'Citation comment' });
    await user.type(composer(), 'One more thing.');
    await user.click(work());
    selectContents(screen.getByText(/Checking the first/).closest('p')!);
    await user.click(screen.getByRole('button', { name: 'Comment on selection' }));
    expect(note()).toHaveFocus();
    await user.keyboard('Check the second fixture.');
    await user.click(work());
    expect(note()).toHaveValue('Check the second fixture.');
    view.rerender(<ChatPane key="replay" model={history()} actions={handlers} />);
    expect(work()).toHaveAttribute('aria-expanded', 'false');
    expect(composer()).toHaveValue('One more thing.');
    await user.click(screen.getByRole('button', { name: 'Edit comment' }));
    expect(note()).toHaveValue('Check the second fixture.');
    await user.keyboard('{End} Please.{Enter}');
    expect(handlers.send).not.toHaveBeenCalled();
    expect(composer()).toHaveFocus();
    expect(screen.queryByRole('textbox', { name: 'Citation comment' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(handlers.send).toHaveBeenCalledWith('> Checking the first **fixture**.\n\nCheck the second fixture. Please.\n\nOne more thing.');
    expect(screen.queryByRole('button', { name: 'Edit comment' })).toBeNull();
    expect(composer()).toHaveValue('');
  });

  it('keeps indentation and backticks when quoting selected code', async () => {
    const user = userEvent.setup();
    const model = { ...createTranscript('find-test'), entries: [message('answer', 'assistant', '~~~~\n    print("```")\n~~~~')] };
    const { container } = render(<ChatPane model={model} actions={actions()} />);
    selectContents(container.querySelector('pre code')!);
    await user.click(screen.getByRole('button', { name: 'Quote selection' }));
    expect(composer()).toHaveValue('> ````\n>     print("```")\n> ````\n\n');
  });
});

describe('Find in thread', () => {
  it('targets only the focused pane, including a read-only thread, and respects a menu request', () => {
    const pair = (request?: number) => (
      <>
        <section aria-label="left"><ChatPane model={history('left')} actions={actions()} readOnly /></section>
        <section aria-label="right"><ChatPane model={history('right')} actions={actions()} focused={false} findRequest={request} /></section>
      </>
    );
    const view = render(pair());
    find();
    expect(field()).toHaveFocus();
    expect(within(screen.getByRole('region', { name: 'left' })).getByRole('search')).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: 'Escape' });
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    view.rerender(pair(1));
    expect(within(screen.getByRole('region', { name: 'right' })).getByRole('search')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close find' }));
    view.rerender(pair(1));
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
  });

  it('steps through a fold and repeated occurrences, wraps both ways and returns focus on Escape', async () => {
    const user = userEvent.setup();
    const { container } = render(<ChatPane model={history()} actions={actions()} />);
    const match = () => container.querySelector('[data-find-current]')?.getAttribute('data-transcript-entry');
    const work = screen.getByRole('button', { name: /Worked/ });
    await user.click(composer());
    find();
    await user.type(field(), 'fixture');
    expect(screen.getByText('1 of 4')).toBeInTheDocument();
    expect(match()).toBe('question');
    expect(work).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard('{Enter}');
    expect(match()).toBe('intermediate');
    expect(work).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('In work log')).toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(work).toHaveAttribute('aria-expanded', 'false');
    expect(match()).toBe('answer');
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(screen.getByText('4 of 4')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Next match' }));
    expect(match()).toBe('question');
    await user.click(screen.getByRole('button', { name: 'Previous match' }));
    expect(match()).toBe('answer');
    find();
    expect(field()).toHaveFocus();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    fireEvent.keyDown(field(), { key: 'Enter', isComposing: true });
    expect(screen.getByText('3 of 4')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(match()).toBeUndefined();
    expect(composer()).toHaveFocus();
  });

  it('keeps the selected message as earlier hits arrive, announces only navigation, and reports a lost match', async () => {
    const user = userEvent.setup();
    const pane = (ids: string[]) => <ChatPane actions={actions()} model={{
      ...history(), entries: ids.map((id) => message(id, 'user', 'Check ' + id + ' now')),
    }} />;
    const { container, rerender } = render(pane(['one', 'two', 'three']));
    const active = () => container.querySelector<HTMLElement>('[data-find-current]')?.dataset.transcriptEntry;
    find();
    await user.type(field(), 'check{Enter}');
    expect(active()).toBe('two');
    const toolbar = within(screen.getByRole('search'));
    const announcement = toolbar.getByRole('status').textContent;
    expect(announcement).toContain('2 of 3');
    rerender(pane(['zero', 'one', 'two', 'three', 'four']));
    expect(active()).toBe('two');
    expect(toolbar.getByText('3 of 5')).toBeInTheDocument();
    expect(toolbar.getByRole('status')).toHaveTextContent(announcement!);
    await user.keyboard('{Enter}');
    expect(active()).toBe('three');
    expect(toolbar.getByRole('status')).toHaveTextContent('4 of 5');
    rerender(pane(['zero', 'one', 'two', 'four']));
    expect(active()).toBeUndefined();
    expect(toolbar.getByText(/selected match is no longer available/i)).toBeVisible();
    await user.keyboard('{Shift>}{Enter}{/Shift}');
    expect(active()).toBe('four');
  });

  it('leaves manually opened work logs open and clears stale matches when a query fails', async () => {
    const user = userEvent.setup();
    const { container } = render(<ChatPane model={history()} actions={actions()} />);
    const work = screen.getByRole('button', { name: /Worked/ });
    await user.click(work);
    find();
    await user.type(field(), 'first');
    expect(screen.getByText('1 of 1')).toBeInTheDocument();
    await user.type(field(), 'xyz');
    expect(screen.getByText('No matches')).toBeInTheDocument();
    expect(container.querySelector('[data-find-current]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Next match' })).toBeDisabled();
    await user.keyboard('{Escape}');
    expect(work).toHaveAttribute('aria-expanded', 'true');
  });
});
