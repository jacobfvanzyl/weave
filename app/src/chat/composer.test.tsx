import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createRef } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppActions, DirectoryListing, PromptImage } from '@/app/app-controller';
import { runCommand } from '@/app/commands';
import { createTranscript } from './acp-transcript';
import { Composer, type ComposerHandle } from './composer';
import { composerDrafts, forgetDraftAttachments } from './composer-drafts';
import { pathToken } from './composer-paths';
import { MAX_PROMPT_IMAGE_BYTES, promptImage } from './prompt-images';
import { MAX_PROMPT_ATTACHMENTS, MAX_TEXT_FILE_BYTES } from './prompt-text-files';

vi.mock('./prompt-images', async (original) => ({
  ...await original<typeof import('./prompt-images')>(),
  promptImage: vi.fn(),
}));

const picture = (name: string): PromptImage => ({ name, mimeType: 'image/jpeg', data: '/9j/AA==' });
const file = (name: string) => new File(['abc'], name, { type: 'image/png' });
const input = () => screen.getByRole('textbox', { name: 'Message agent' }) as HTMLTextAreaElement;
const send = () => screen.getByRole('button', { name: 'Send message' });
const paste = (...files: File[]) => fireEvent.paste(input(), { clipboardData: { files, getData: () => '' } });
const drop = (...files: File[]) => fireEvent.drop(input(), { dataTransfer: { files, types: ['Files'] } });

function props(id = 'thread') {
  const model = createTranscript(id);
  model.availableCommands = [
    { name: 'plan', description: 'Make a plan' },
    { name: 'review', description: 'Review the changes', input: { hint: 'Path to review' } },
  ];
  return {
    actions: {
      send: vi.fn<() => void | Promise<void>>(), setDraftText: vi.fn(), setMode: vi.fn(), setConfigOption: vi.fn(),
      respondToPermission: vi.fn(), respondToElicitation: vi.fn(), cancelTurn: vi.fn(),
    },
    onJump: vi.fn(), canSteer: false, canAttachImages: true, queuePaused: false, model, queued: [],
  };
}

beforeEach(() => {
  composerDrafts.clear();
  vi.mocked(promptImage).mockReset().mockImplementation(async (image) => picture(image.name));
});

describe('the keyboard in the composer', () => {
  it('focuses the active Block even if another composer mounted later', () => {
    const left = props('left');
    const right = props('right');
    const panes = (first: boolean) => <><Composer {...left} focused={first} /><Composer {...right} focused={!first} /></>;
    const view = render(panes(true));
    const [one, two] = screen.getAllByRole('textbox');
    expect(one.id).not.toEqual(two.id);
    act(() => { runCommand('composer.focus'); });
    expect(one).toHaveFocus();
    view.rerender(panes(false));
    act(() => { runCommand('composer.focus'); });
    expect(two).toHaveFocus();
  });

  it('appends text without overwriting the draft, restores the caret and saves only in this thread', async () => {
    const user = userEvent.setup();
    const ref = createRef<ComposerHandle>();
    const state = props();
    render(<Composer {...state} ref={ref} draftKey="mac/thread" />);
    await user.type(input(), 'An existing draft');
    act(() => ref.current?.insertText('> A quote\n\n'));
    const combined = 'An existing draft\n\n> A quote\n\n';
    expect(input()).toHaveValue(combined);
    expect(input()).toHaveFocus();
    expect(input().selectionStart).toBe(combined.length);
    expect(input().selectionEnd).toBe(combined.length);
    expect(composerDrafts.get('mac/thread')?.text).toBe(combined);
    expect(state.actions.setDraftText).toHaveBeenLastCalledWith('mac/thread', combined);
    expect(state.actions.send).not.toHaveBeenCalled();
  });

  it('completes a slash command with either Return or Tab and announces its input hint', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} />);
    await user.type(input(), '/');
    const menu = screen.getByRole('listbox', { name: 'Agent commands' });
    const [plan, review] = within(menu).getAllByRole('option');
    expect(input()).toHaveAttribute('aria-controls', menu.id);
    expect(input()).toHaveAttribute('aria-activedescendant', plan.id);
    await user.keyboard('{ArrowUp}');
    expect(review).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}');
    expect(plan).toHaveAttribute('aria-selected', 'true');
    await user.keyboard('{ArrowDown}{Enter}');
    expect(input()).toHaveValue('/review ');
    expect(input()).toHaveAccessibleDescription('Path to review');
    expect(input()).toHaveFocus();
    expect(state.actions.send).not.toHaveBeenCalled();
    await user.keyboard('src{Enter}');
    expect(state.actions.send).toHaveBeenCalledWith('/review src');
    await user.type(input(), '/pla{Tab}');
    expect(input()).toHaveValue('/plan ');
    expect(input()).toHaveFocus();
    expect(state.actions.send).toHaveBeenCalledTimes(1);
  });

  it('lets Escape keep the typed command literal and ignores IME confirmation keys', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} />);
    await user.type(input(), '/p');
    fireEvent.compositionStart(input());
    fireEvent.keyDown(input(), { key: 'Enter' });
    fireEvent.compositionEnd(input());
    fireEvent.keyDown(input(), { key: 'Enter', keyCode: 229 });
    expect(input()).toHaveValue('/p');
    expect(state.actions.send).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    expect(input()).toHaveValue('/p');
    await user.keyboard('{Enter}');
    expect(state.actions.send).toHaveBeenCalledWith('/p');
  });

  it('offers an explicit queue action beside steering, preserving Return as steer', async () => {
    const user = userEvent.setup();
    const state = props();
    state.model.turn = { status: 'running' };
    const { rerender } = render(<Composer {...state} canSteer />);
    const queue = () => screen.queryByRole('button', { name: 'Queue after this turn' });
    expect(queue()).not.toBeInTheDocument();
    rerender(<Composer {...state} canSteer actions={{ ...state.actions, canChooseQueue: true }} />);
    expect(queue()).toBeDisabled();
    await user.type(input(), 'First{Enter}');
    expect(state.actions.send).toHaveBeenNthCalledWith(1, 'First');
    await user.type(input(), 'Second');
    await user.click(queue()!);
    expect(state.actions.send).toHaveBeenNthCalledWith(2, 'Second', undefined, 'queue');
    await user.type(input(), 'Third{Meta>}{Enter}{/Meta}');
    expect(state.actions.send).toHaveBeenNthCalledWith(3, 'Third', undefined, 'queue');
    await user.type(input(), 'Fourth');
    paste(file('chart.png'));
    await screen.findByRole('img', { name: 'chart.png' });
    await user.keyboard('{Control>}{Enter}{/Control}');
    expect(state.actions.send).toHaveBeenNthCalledWith(4, 'Fourth', [picture('chart.png')], 'queue');
    expect(state.actions.send).toHaveBeenCalledTimes(4);
    expect(input()).toHaveValue('');
  });
});

describe('attaching photos to a prompt', () => {
  it('opens a full preview of a dropped photo and returns to the unsent draft', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} />);
    await user.type(input(), 'Compare these');
    fireEvent.dragOver(input(), { dataTransfer: { types: ['Files'] } });
    expect(screen.getByText('Drop photos to attach')).toBeVisible();
    drop(file('draft.png'));
    expect(screen.queryByText('Drop photos to attach')).not.toBeInTheDocument();
    await user.click(await screen.findByRole('button', { name: 'Preview draft.png' }));
    const preview = screen.getByRole('dialog', { name: 'draft.png' });
    expect(within(preview).getByRole('img', { name: 'draft.png' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(input()).toHaveValue('Compare these');
    expect(state.actions.send).not.toHaveBeenCalled();
  });

  it('keeps pasted, dropped and picked files in order and blocks sending until they are ready', async () => {
    const user = userEvent.setup();
    const state = props();
    let finish!: (image: PromptImage) => void;
    vi.mocked(promptImage).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    render(<Composer {...state} />);
    await user.type(input(), 'Look at these');
    paste(file('one.png'));
    expect(screen.getByRole('status', { name: 'Preparing one.png' })).toBeInTheDocument();
    expect(send()).toBeDisabled();
    await user.keyboard('{Enter}');
    expect(state.actions.send).not.toHaveBeenCalled();
    drop(file('two.png'));
    await user.upload(screen.getByLabelText('Photos to attach'), file('three.png'));
    await act(async () => finish(picture('one.png')));
    expect(screen.getAllByRole('img').map((img) => img.getAttribute('alt'))).toEqual(['one.png', 'two.png', 'three.png']);
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('Look at these', ['one.png', 'two.png', 'three.png'].map(picture));
    expect(screen.queryByRole('list', { name: 'Attached photos' })).not.toBeInTheDocument();
  });

  it('never resurrects a removed photo when a previous image conversion finishes', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} />);
    drop(file('done.png'));
    await screen.findByRole('img', { name: 'done.png' });
    let finish!: (image: PromptImage) => void;
    vi.mocked(promptImage).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    paste(file('slow.png'), file('keep.png'));
    await user.click(screen.getByRole('button', { name: 'Remove done.png' }));
    await user.click(screen.getByRole('button', { name: 'Remove slow.png' }));
    await act(async () => finish(picture('slow.png')));
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('', [picture('keep.png')]);
  });

  it('does not intercept normal text paste or send images to an agent without image support', async () => {
    const user = userEvent.setup();
    const state = props();
    const view = render(<Composer {...state} canAttachImages={false} />);
    await user.click(input());
    await user.paste('Write a review');
    expect(input()).toHaveValue('Write a review');
    paste(file('screenshot.png'));
    expect(screen.getByRole('alert')).toHaveTextContent("This agent doesn't accept photos.");
    drop(file('chart.png'));
    expect(promptImage).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Dismiss photo error' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    view.rerender(<Composer {...state} />);
    drop(new File(['document'], 'a.txt', { type: 'text/plain' }));
    expect(promptImage).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Choose image files');
    paste(file('ok.png'));
    await screen.findByRole('img', { name: 'ok.png' });
    view.rerender(<Composer {...state} canAttachImages={false} />);
    expect(send()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Remove ok.png' }));
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('Write a review');
  });

  it('enforces the size limit across batches without losing accepted photos', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} />);
    paste(file('first.png'));
    await screen.findByRole('img', { name: 'first.png' });
    vi.mocked(promptImage).mockResolvedValueOnce({ ...picture('huge.png'), data: 'x'.repeat(MAX_PROMPT_IMAGE_BYTES) });
    drop(file('huge.png'));
    expect(await screen.findByRole('alert')).toHaveTextContent('too large');
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('', [picture('first.png')]);
  });

  it('restores a failed send without attaching its photos to the next draft', async () => {
    const user = userEvent.setup();
    const state = props();
    let fail!: () => void;
    state.actions.send.mockImplementation(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    render(<Composer {...state} />);
    paste(file('retry.png'));
    await screen.findByRole('img', { name: 'retry.png' });
    await user.type(input(), 'Retry{Enter}');
    await act(async () => fail());
    expect(input()).toHaveValue('Retry');
    expect(screen.getByRole('img', { name: 'retry.png' })).toBeInTheDocument();
    await user.keyboard('{Enter}Next');
    await act(async () => fail());
    expect(input()).toHaveValue('Next');
    expect(screen.queryByRole('img', { name: 'retry.png' })).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    paste(file('new.png'));
    await screen.findByRole('img', { name: 'new.png' });
    await act(async () => fail());
    expect(input()).toHaveValue('');
    expect(screen.getByRole('img', { name: 'new.png' })).toBeInTheDocument();
  });

  it('removes just one photo after a failed send returns to a remounted composer', async () => {
    const user = userEvent.setup();
    const state = props('one');
    let fail!: () => void;
    state.actions.send.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    const first = <Composer key="one" {...state} />;
    const view = render(first);
    drop(file('first.png'));
    await screen.findByRole('img', { name: 'first.png' });
    await user.click(send());
    view.rerender(<Composer key="two" {...props('two')} />);
    view.rerender(first);
    await act(async () => fail());
    drop(file('second.png'));
    await screen.findByRole('img', { name: 'second.png' });
    await user.click(screen.getByRole('button', { name: 'Remove first.png' }));
    expect(screen.getByRole('img', { name: 'second.png' })).toBeInTheDocument();
    await user.click(send());
    expect(state.actions.send).toHaveBeenLastCalledWith('', [picture('second.png')]);
  });

  it('can restore an unsent message after clearing a replacement or dismiss it without sending', async () => {
    const user = userEvent.setup();
    const state = props();
    let fail!: () => void;
    state.actions.send.mockImplementation(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    render(<Composer {...state} />);
    await user.type(input(), 'Earlier{Enter}Newer');
    await act(async () => fail());
    await user.clear(input());
    expect(input()).toHaveValue('');
    await user.click(screen.getByRole('button', { name: 'Restore' }));
    expect(input()).toHaveValue('Earlier');
    expect(input()).toHaveFocus();
    expect(state.actions.send).toHaveBeenCalledTimes(1);
    await user.keyboard('{Enter}Newer');
    await act(async () => fail());
    await user.click(screen.getByRole('button', { name: 'Discard unsent message' }));
    expect(screen.queryByRole('list', { name: 'Unsent messages' })).not.toBeInTheDocument();
    expect(input()).toHaveValue('Newer');
    expect(state.actions.send).toHaveBeenCalledTimes(2);
  });
});

describe('completing a path in the thread directory', () => {
  const files = () => ({ hostId: 'mac', cwd: '/work', listDirectory: vi.fn<AppActions['listDirectory']>() });
  const listing = (path: string, directories: string[], files: string[]): DirectoryListing => ({
    path, directories, files, home: '/home', truncated: false,
  });

  it('leaves email addresses, absolute paths, parent paths and ordinary words intact', () => {
    for (const text of ['email@example.org', 'cc: test@example.com', 'code.ts', '@/etc/', '@../', '@src/../', '@src//', '@"../folder/']) {
      expect(pathToken(text, text.length)).toBeUndefined();
    }
  });

  it('filters names locally and uses Return or Tab to walk into a directory, without sending', async () => {
    const user = userEvent.setup();
    const state = props();
    const source = files();
    source.listDirectory.mockResolvedValueOnce(listing('/work', ['an-app', 'app'], ['README.md']))
      .mockResolvedValueOnce(listing('/work/app', [], ['a.ts', 'my notes.md']));
    render(<Composer {...state} files={source} />);
    await user.type(input(), 'Compare @a');
    const menu = await screen.findByRole('listbox', { name: 'Files and folders' });
    expect(source.listDirectory).toHaveBeenCalledWith({ hostId: 'mac', path: '/work' });
    await user.keyboard('pp');
    expect(within(menu).getAllByRole('option').map((item) => item.textContent)).toEqual(['app/', 'an-app/']);
    expect(source.listDirectory).toHaveBeenCalledTimes(1);
    await user.keyboard('{Tab}');
    expect(input()).toHaveValue('Compare @app/');
    await screen.findByRole('option', { name: 'my notes.md' });
    expect(source.listDirectory).toHaveBeenLastCalledWith({ hostId: 'mac', path: '/work/app' });
    await user.keyboard('{ArrowDown}{Enter}');
    expect(input()).toHaveValue('Compare @"app/my notes.md" ');
    expect(input()).toHaveFocus();
    expect(state.actions.send).not.toHaveBeenCalled();
    await user.keyboard('now{Enter}');
    expect(state.actions.send).toHaveBeenCalledWith('Compare @"app/my notes.md" now');
  });

  it('keeps the suffix and puts the caret after a path chosen in the middle of a draft', async () => {
    const user = userEvent.setup();
    const source = files();
    source.listDirectory.mockResolvedValueOnce(listing('/work', ['New folder'], []))
      .mockResolvedValueOnce(listing('/work/New folder', [], ['Q1 "notes".md']));
    render(<Composer {...props()} files={source} />);
    await user.type(input(), 'Review  today');
    input().setSelectionRange(7, 7);
    await user.keyboard('@New');
    await user.click(await screen.findByRole('option', { name: 'New folder/' }));
    expect(input()).toHaveValue('Review @"New folder/" today');
    await user.click(await screen.findByRole('option', { name: 'Q1 "notes".md' }));
    const mention = 'Review @' + JSON.stringify('New folder/Q1 "notes".md') + ' ';
    expect(input()).toHaveValue(mention + 'today');
    expect(input().selectionStart).toBe(mention.length);
    await user.keyboard('again ');
    expect(input()).toHaveValue(mention + 'again today');
  });

  it('looks up hidden names only after a dot, and ignores the stale or cancelled answer', async () => {
    const user = userEvent.setup();
    const state = props();
    const source = files();
    let finish!: (value: DirectoryListing) => void;
    source.listDirectory.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(listing('/work', [], ['.gitignore', 'keep.txt']));
    render(<Composer {...state} files={source} />);
    await user.type(input(), '@');
    await waitFor(() => expect(source.listDirectory).toHaveBeenCalledTimes(1));
    await user.keyboard('{Enter}');
    expect(state.actions.send).not.toHaveBeenCalled();
    await user.keyboard('.g');
    await screen.findByRole('option', { name: '.gitignore' });
    expect(source.listDirectory).toHaveBeenLastCalledWith({ hostId: 'mac', path: '/work', hidden: true });
    await act(async () => finish(listing('/work', [], ['late.go'])));
    expect(screen.queryByRole('option', { name: 'late.go' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: '.gitignore' })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    expect(input()).toHaveValue('@.g');
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    await user.keyboard('{Enter}');
    expect(state.actions.send).toHaveBeenCalledWith('@.g');
  });

  it('does not look up a quoted draft, and keeps typed text after a Host error', async () => {
    const user = userEvent.setup();
    const ref = createRef<ComposerHandle>();
    const source = files();
    source.listDirectory.mockRejectedValueOnce(new Error("The Host isn't connected."));
    render(<Composer {...props()} ref={ref} files={source} />);
    act(() => ref.current?.insertText('> See @docs'));
    expect(screen.queryByText('Looking up paths…')).not.toBeInTheDocument();
    await user.keyboard('/a');
    expect(await screen.findByText("The Host isn't connected.")).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Dismiss path suggestions' }));
    expect(input()).toHaveValue('> See @docs/a');
    expect(input()).toHaveFocus();
    expect(source.listDirectory).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("The Host isn't connected.")).not.toBeInTheDocument();
  });
});

describe('text and code attachments', () => {
  const note = (name: string, text = 'Hello 🌍', type = 'text/plain') => new File([text], name, { type });
  const resource = (name: string, text = 'Hello 🌍', mimeType = 'text/plain') => ({
    resource: { uri: 'attachment:///' + encodeURIComponent(name), text, mimeType },
  });
  const documentInput = () => screen.getByLabelText('Text files to attach');

  it('keeps an older failed prompt on its thread, adding it only by request, including its files', async () => {
    const user = userEvent.setup();
    const state = props('one');
    let fail!: () => void;
    state.actions.send.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    const first = <Composer key="one" {...state} canAttachTextFiles />;
    const view = render(first);
    drop(note('draft.md', 'first file'), file('earlier.png'));
    await screen.findByRole('img', { name: 'earlier.png' });
    await user.type(input(), 'First attempt{Enter}Keep this');
    drop(note('draft.md', 'second file'));
    await screen.findByRole('button', { name: 'Preview draft.md' });
    view.rerender(<Composer key="two" {...props('two')} />);
    await act(async () => fail());
    expect(screen.queryByRole('list', { name: 'Unsent messages' })).not.toBeInTheDocument();
    expect(localStorage.getItem('weave.composerDrafts')).not.toMatch(/First attempt|first file|earlier.png/);
    view.rerender(first);
    expect(input()).toHaveValue('Keep this');
    expect(screen.queryByRole('img', { name: 'earlier.png' })).not.toBeInTheDocument();
    const older = screen.getByRole('list', { name: 'Unsent messages' });
    expect(older).toHaveTextContent('First attempt');
    expect(older).not.toHaveTextContent('first file');
    within(older).getByRole('button', { name: 'Add to draft' }).focus();
    await user.keyboard('{Enter}');
    expect(input()).toHaveFocus();
    expect(input()).toHaveValue('Keep this\n\nFirst attempt');
    expect(input().selectionStart).toBe(input().value.length);
    expect(screen.getByRole('button', { name: 'Preview draft (2).md' })).toBeInTheDocument();
    expect(screen.getByRole('img', { name: 'earlier.png' })).toBeInTheDocument();
    expect(state.actions.send).toHaveBeenCalledTimes(1);
    await user.click(send());
    expect(state.actions.send).toHaveBeenLastCalledWith('Keep this\n\nFirst attempt',
      [resource('draft.md', 'second file'), resource('draft (2).md', 'first file'), picture('earlier.png')]);
  });

  it('leaves both drafts intact if their combined attachments exceed the limit', async () => {
    const user = userEvent.setup();
    const state = props();
    let fail!: () => void;
    state.actions.send.mockImplementationOnce(() => new Promise<void>((_, reject) => { fail = () => reject(new Error('offline')); }));
    render(<Composer {...state} canAttachTextFiles />);
    drop(note('saved.txt'));
    await screen.findByRole('button', { name: 'Preview saved.txt' });
    await user.type(input(), 'Earlier{Enter}Later');
    drop(...Array.from({ length: MAX_PROMPT_ATTACHMENTS }, (_, i) => note(`${i}.txt`)));
    await screen.findByRole('button', { name: `Preview ${MAX_PROMPT_ATTACHMENTS - 1}.txt` });
    await act(async () => fail());
    await user.click(screen.getByRole('button', { name: 'Add to draft' }));
    expect(screen.getByRole('alert')).toHaveTextContent(`up to ${MAX_PROMPT_ATTACHMENTS}`);
    expect(input()).toHaveValue('Later');
    expect(screen.getByRole('list', { name: 'Unsent messages' })).toHaveTextContent('Earlier');
    expect(screen.getAllByRole('button', { name: /Preview/ })).toHaveLength(MAX_PROMPT_ATTACHMENTS);
    await user.click(screen.getByRole('button', { name: 'Remove 0.txt' }));
    await user.click(screen.getByRole('button', { name: 'Add to draft' }));
    expect(input()).toHaveValue('Later\n\nEarlier');
    expect(screen.getByRole('button', { name: 'Preview saved.txt' })).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Unsent messages' })).not.toBeInTheDocument();
  });

  it('keeps selected files with the thread across navigation and persists only the text', async () => {
    const user = userEvent.setup();
    const state = props('one');
    const one = <Composer key="one" {...state} canAttachTextFiles />;
    const view = render(one);
    drop(note('private.txt', 'local attachment'), file('photo.jpg'));
    await screen.findByRole('button', { name: 'Preview photo.jpg' });
    await user.type(input(), 'Read this');
    const stored = JSON.parse(localStorage.getItem('weave.composerDrafts') ?? '{}');
    expect(stored.one).toBe('Read this');
    expect(JSON.stringify(stored)).not.toMatch(/private.txt|local attachment|photo.jpg|9j\/AA/);
    view.rerender(<Composer key="two" {...props('two')} canAttachTextFiles />);
    expect(screen.queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument();
    view.rerender(one);
    expect(input()).toHaveValue('Read this');
    expect(screen.getByRole('button', { name: 'Preview private.txt' })).toBeVisible();
    drop(note('extra.txt'));
    await screen.findByRole('button', { name: 'Preview extra.txt' });
    await user.click(screen.getByRole('button', { name: 'Remove photo.jpg' }));
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('Read this', [resource('private.txt', 'local attachment'), resource('extra.txt')]);
    view.rerender(<Composer key="two" {...props('two')} />);
    view.rerender(one);
    expect(screen.queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument();
  });

  it('drops in-memory attachments at a pairing change, even on a late failure', async () => {
    const user = userEvent.setup();
    const state = props('agent');
    let reject!: () => void;
    state.actions.send.mockImplementation(() => new Promise<void>((_, fail) => { reject = () => fail(new Error('offline')); }));
    render(<Composer {...state} canAttachTextFiles />);
    await user.type(input(), 'Read this');
    drop(note('local.txt'));
    await screen.findByRole('button', { name: 'Preview local.txt' });
    act(() => forgetDraftAttachments());
    expect(screen.queryByRole('button', { name: 'Preview local.txt' })).not.toBeInTheDocument();
    expect(input()).toHaveValue('Read this');
    drop(note('again.txt'));
    await screen.findByRole('button', { name: 'Preview again.txt' });
    await user.click(send());
    act(() => forgetDraftAttachments());
    await act(async () => reject());
    expect(screen.queryByRole('button', { name: /Preview/ })).not.toBeInTheDocument();
  });

  it('reads only files picked or dropped on a capable thread, never ordinary clipboard data', async () => {
    const user = userEvent.setup();
    const state = props();
    const doc = note('draft.ts');
    const read = vi.spyOn(doc, 'arrayBuffer');
    const view = render(<Composer {...state} />);
    expect(screen.queryByLabelText('Text files to attach')).not.toBeInTheDocument();
    drop(doc);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose image files');
    view.rerender(<Composer {...state} canAttachTextFiles />);
    paste(doc);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose or drop text files');
    expect(read).not.toHaveBeenCalled();
    await user.upload(documentInput(), doc);
    await screen.findByRole('button', { name: 'Preview draft.ts' });
    expect(read).toHaveBeenCalledTimes(1);
    expect(send()).toBeEnabled();
    view.rerender(<Composer {...state} />);
    expect(send()).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent("This agent doesn't accept text files.");
    await user.click(screen.getByRole('button', { name: 'Remove draft.ts' }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(state.actions.send).not.toHaveBeenCalled();
  });

  it('previews literal code, escapes the file name and queues mixed attachments in order', async () => {
    const user = userEvent.setup();
    const state = props();
    state.model.turn = { status: 'running' };
    const name = 'Draft #1 — 50%?.html';
    const source = '<img src="https://example.invalid/image">\nHello 🌍';
    render(<Composer {...state} canSteer canAttachTextFiles actions={{ ...state.actions, canChooseQueue: true }} />);
    await user.click(screen.getByRole('button', { name: 'Attach files' }));
    expect(screen.getByRole('menuitem', { name: 'Attach photos' })).toBeVisible();
    expect(screen.getByRole('menuitem', { name: 'Attach text or code files' })).toBeVisible();
    await user.keyboard('{Escape}');
    await user.upload(documentInput(), note(name, source, 'text/html'));
    drop(file('screenshot.png'), note('example.ts', 'const n = 1;', 'video/mp2t'));
    await screen.findByRole('button', { name: 'Preview example.ts' });
    const files = screen.getByRole('list', { name: 'Attached files' });
    expect(within(files).getAllByRole('listitem')).toHaveLength(3);
    await user.click(within(files).getByRole('button', { name: 'Preview ' + name }));
    const preview = screen.getByRole('dialog', { name });
    expect(within(preview).getByLabelText('File contents').textContent).toBe(source);
    expect(preview.querySelector('img')).toBeNull();
    await user.keyboard('{Escape}');
    await user.type(input(), 'Compare{Meta>}{Enter}{/Meta}');
    expect(state.actions.send).toHaveBeenCalledWith('Compare', [
      resource(name, source, 'text/html'), picture('screenshot.png'), resource('example.ts', 'const n = 1;'),
    ], 'queue');
    expect(screen.queryByRole('list', { name: 'Attached files' })).not.toBeInTheDocument();
    expect(localStorage.getItem('weave.composerDrafts')).not.toContain(source);
  });

  it('reads a batch of text files together but names them in drop order', async () => {
    const user = userEvent.setup();
    const state = props();
    const slow = note('draft.md', 'first');
    const quick = note('draft.md', 'second');
    const third = note('plan.md', 'third');
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(slow, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const read = vi.spyOn(quick, 'arrayBuffer');
    render(<Composer {...state} canAttachTextFiles />);
    drop(slow, quick, third);
    expect(read).toHaveBeenCalledTimes(1);
    expect(send()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Remove plan.md' }));
    await act(async () => finish(new TextEncoder().encode('first').buffer));
    expect(read).toHaveBeenCalledTimes(1);
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('', [resource('draft.md', 'first'), resource('draft (2).md', 'second')]);
  });

  it('stops waiting when a later file in a batch is removed', async () => {
    const user = userEvent.setup();
    const state = props();
    const slow = note('blocked.md');
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(slow, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const keep = note('keep.md');
    const read = vi.spyOn(keep, 'arrayBuffer');
    render(<Composer {...state} canAttachTextFiles />);
    drop(keep, slow);
    await user.click(screen.getByRole('button', { name: 'Remove blocked.md' }));
    await screen.findByRole('button', { name: 'Preview keep.md' });
    expect(read).toHaveBeenCalledTimes(1);
    await user.click(send());
    await act(async () => finish(new TextEncoder().encode('too late').buffer));
    expect(state.actions.send).toHaveBeenCalledWith('', [resource('keep.md')]);
    expect(screen.queryByRole('button', { name: 'Preview blocked.md' })).toBeNull();
  });

  it('disambiguates different files with the same name and skips an exact duplicate', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} canAttachTextFiles canAttachImages={false} />);
    expect(screen.getByRole('button', { name: 'Attach text files' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Attach photos' })).not.toBeInTheDocument();
    drop(note('notes.md', 'first'), note('notes.md', 'second'), note('notes.md', 'second'));
    expect(await screen.findByRole('alert')).toHaveTextContent('already attached');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
    await user.click(screen.getByRole('button', { name: 'Remove notes.md' }));
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('', [resource('notes (2).md', 'second')]);
  });

  it('steers with a safe basename and never sends a client filesystem path', async () => {
    const user = userEvent.setup();
    const state = props();
    state.model.turn = { status: 'running' };
    render(<Composer {...state} canSteer canAttachTextFiles actions={{ ...state.actions, canChooseQueue: true }} />);
    drop(note('private\\folder/notes\u202e.md'));
    await screen.findByRole('button', { name: 'Preview notes�.md' });
    await user.type(input(), 'Include this change{Enter}');
    expect(state.actions.send).toHaveBeenCalledWith('Include this change', [resource('notes�.md')]);
  });

  it('rejects binary, invalid UTF-8, empty or oversized files and keeps the previous selection', async () => {
    const user = userEvent.setup();
    const state = props();
    render(<Composer {...state} canAttachTextFiles />);
    drop(note('keep.txt'));
    await screen.findByRole('button', { name: 'Preview keep.txt' });
    drop(note('photo.bin', 'abc\0def'));
    expect(await screen.findByRole('alert')).toHaveTextContent("isn't plain text");
    const pdf = note('report.pdf', 'PDF text', 'application/pdf');
    const readPDF = vi.spyOn(pdf, 'arrayBuffer');
    drop(pdf);
    expect(await screen.findByRole('alert')).toHaveTextContent('report.pdf');
    expect(readPDF).not.toHaveBeenCalled();
    drop(new File([new Uint8Array([255, 254])], 'invalid.txt'));
    expect(await screen.findByRole('alert')).toHaveTextContent('UTF-8');
    drop(note('empty.txt', ''));
    expect(await screen.findByRole('alert')).toHaveTextContent('empty');
    const huge = note('huge.txt', 'x'.repeat(MAX_TEXT_FILE_BYTES + 1));
    const read = vi.spyOn(huge, 'arrayBuffer');
    drop(huge);
    expect(screen.getByRole('alert')).toHaveTextContent('256 KiB');
    expect(read).not.toHaveBeenCalled();
    const small = note('smaller.txt', 'x'.repeat(MAX_TEXT_FILE_BYTES));
    const smallerRead = vi.spyOn(small, 'arrayBuffer');
    drop(small, small, small, small);
    expect(screen.getByRole('alert')).toHaveTextContent('1 MiB');
    expect(smallerRead).not.toHaveBeenCalled();
    drop(...Array.from({ length: MAX_PROMPT_ATTACHMENTS }, (_, index) => note(`${index}.txt`)));
    expect(screen.getByRole('alert')).toHaveTextContent(`up to ${MAX_PROMPT_ATTACHMENTS}`);
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('', [resource('keep.txt')]);
  });

  it('cancels a pending file read and restores a failed send without leaking it into a later draft', async () => {
    const user = userEvent.setup();
    const state = props();
    const slow = note('slow.md');
    let finish!: (value: ArrayBuffer) => void;
    vi.spyOn(slow, 'arrayBuffer').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    let reject!: () => void;
    state.actions.send.mockImplementation(() => new Promise<void>((_, fail) => { reject = () => fail(new Error('offline')); }));
    render(<Composer {...state} canAttachTextFiles />);
    await user.type(input(), 'Original');
    drop(slow, note('keep.md'));
    expect(send()).toBeDisabled();
    await user.click(screen.getByRole('button', { name: 'Remove slow.md' }));
    await screen.findByRole('button', { name: 'Preview keep.md' });
    await act(async () => finish(new TextEncoder().encode('Old file').buffer));
    await user.click(send());
    expect(state.actions.send).toHaveBeenCalledWith('Original', [resource('keep.md')]);
    await act(async () => reject());
    expect(input()).toHaveValue('Original');
    expect(screen.getByRole('button', { name: 'Preview keep.md' })).toBeInTheDocument();
    await user.click(send());
    await user.type(input(), 'Later');
    await act(async () => reject());
    expect(input()).toHaveValue('Later');
    expect(screen.queryByRole('button', { name: 'Preview keep.md' })).not.toBeInTheDocument();
  });

  it('labels a document-only message in the queue without leaking its contents', () => {
    const state = props();
    render(<Composer {...state} queued={[{ id: '1', text: '', attachments: [resource('A&B.md', 'Document contents')] }]}
      actions={{ ...state.actions, removeQueued: vi.fn() }} />);
    const queue = screen.getByRole('list', { name: 'Queued messages' });
    expect(queue).toHaveTextContent('A&B.md');
    expect(queue).not.toHaveTextContent('Document contents');
    expect(within(queue).getByRole('button', { name: 'Remove queued message: A&B.md' })).toBeVisible();
  });
});
