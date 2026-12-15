import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  composerDrafts, discardComposerDraft, forgetDraftAttachments, moveComposerDraft,
  submitComposerDraft, writeComposerDraft, type AttachmentSelection,
} from './composer-drafts';
import { MAX_PROMPT_IMAGE_BYTES } from './prompt-images';

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

describe('composer drafts', () => {
  it('outlive the web view, as when iOS discards it in the background', async () => {
    const before = await import('./composer-drafts');
    before.writeComposerDraft('host-1/s-1', { revision: 3, text: 'half a thought' });
    before.writeComposerDraft('host-1/s-2', { revision: 1, text: 'sent' });
    before.writeComposerDraft('host-1/s-2', { revision: 2, text: '' });

    vi.resetModules();
    const after = await import('./composer-drafts');
    expect([...after.composerDrafts]).toEqual([['host-1/s-1', { revision: 0, text: 'half a thought' }]]);

    after.discardComposerDraft('host-1/s-1');
    vi.resetModules();
    expect((await import('./composer-drafts')).composerDrafts.size).toBe(0);
  });

  it('restores an editable citation after a web view restart and after rejection, without persisting file handles', async () => {
    const before = await import('./composer-drafts');
    const citations = [{
      id: 'c', messageId: 't:entry:3', chunk: 0, part: 0, offset: 4, text: 'fixture', markdown: '**fixture**', comment: 'Check again',
    }];
    before.writeComposerDraft('host/t', {
      revision: 2, text: '', citations,
      selection: { items: [{ id: 1, name: 'private.png', photo: true, size: 5, file: new File(['local'], 'private.png') }] },
    });
    vi.resetModules();
    const after = await import('./composer-drafts');
    expect(after.composerDrafts.get('host/t')).toEqual({ revision: 0, text: '', citations });
    const restore = after.submitComposerDraft('host/t', after.composerDrafts.get('host/t')!);
    expect(after.composerDrafts.get('host/t')?.citations).toBeUndefined();
    expect(restore()?.citations).toEqual(citations);
    const late = after.submitComposerDraft('host/t', after.composerDrafts.get('host/t')!);
    after.writeComposerDraft('host/t', { ...after.composerDrafts.get('host/t')!, revision: 4, text: 'Keep this' });
    late();
    expect(after.composerDrafts.get('host/t')?.text).toBe('Keep this');
    expect(after.composerDrafts.get('host/t')?.unsent?.[0]?.citations).toEqual(citations);
    after.forgetDraftAttachments();
    after.discardComposerDraft('host/t');
  });

  it('start empty from storage they can’t read', async () => {
    localStorage.setItem('weave.composerDrafts', '{not json');
    expect((await import('./composer-drafts')).composerDrafts.size).toBe(0);
  });
});

function edit(key: string, text: string, selection?: AttachmentSelection) {
  const current = composerDrafts.get(key);
  const draft = { ...current, revision: (current?.revision ?? 0) + 1, text, selection };
  writeComposerDraft(key, draft);
  return draft;
}

function failAfterEdit(key: string, text: string, selection?: AttachmentSelection) {
  const restore = submitComposerDraft(key, edit(key, text, selection));
  edit(key, 'In progress');
  restore();
}

const unsent = (key: string) => composerDrafts.get(key)?.unsent?.map(({ text }) => text) ?? [];

describe('recovering unsent messages', () => {
  beforeEach(() => {
    composerDrafts.clear();
    vi.useFakeTimers();
  });

  afterEach(() => {
    forgetDraftAttachments();
    composerDrafts.clear();
    vi.useRealTimers();
  });

  it.each([['in order', true], ['in reverse order', false]] as const)('preserves both messages when sends fail %s', (_, earlierFirst) => {
    const first = submitComposerDraft('one', edit('one', 'First'));
    const second = submitComposerDraft('one', edit('one', 'Second'));
    if (earlierFirst) first();
    second();
    if (!earlierFirst) first();
    expect(composerDrafts.get('one')?.text).toBe('Second');
    expect(unsent('one')).toEqual(['First']);
  });

  it('follows the first thread when an unchanged Bot send fails late, even after leaving the Bot', () => {
    const fail = submitComposerDraft('bot', edit('bot', 'Please investigate'));
    moveComposerDraft('bot', 'host/one');
    fail();
    expect(composerDrafts.has('bot')).toBe(false);
    expect(composerDrafts.get('host/one')?.text).toBe('Please investigate');
    expect(JSON.parse(localStorage.getItem('weave.composerDrafts')!)).toEqual({ 'host/one': 'Please investigate' });
  });

  it('keeps both pending sends and their replacements when the new thread already has a composer', () => {
    failAfterEdit('bot', 'Earliest');
    const first = submitComposerDraft('bot', edit('bot', 'Starting'));
    edit('bot', 'One more thing');
    const second = submitComposerDraft('host/one', edit('host/one', 'In the thread'));
    moveComposerDraft('bot', 'host/one');
    first();
    expect(composerDrafts.get('host/one')?.text).toBe('');
    second();
    expect(composerDrafts.get('host/one')?.text).toBe('In the thread');
    expect(unsent('host/one')).toEqual(['Starting', 'One more thing', 'Earliest']);
    expect(JSON.parse(localStorage.getItem('weave.composerDrafts')!)).toEqual({ 'host/one': 'In the thread' });
  });

  it('drops files and invalidates a moved pending send when pairing changes', () => {
    const photo = { data: 'aGVsbG8=', mimeType: 'image/jpeg' };
    const selection = { items: [{ id: 0, name: 'a.jpg', photo: true, size: 5, value: photo }] };
    const first = submitComposerDraft('bot', edit('bot', 'Starting', selection));
    edit('host/one', 'Typing here', selection);
    moveComposerDraft('bot', 'host/one');
    forgetDraftAttachments();
    first();
    expect(composerDrafts.has('bot')).toBe(false);
    expect(composerDrafts.get('host/one')).toEqual({ revision: 2, text: 'Typing here' });
  });

  it('expires each recovery while away from its thread and leaves current drafts alone', () => {
    failAfterEdit('one', 'First');
    vi.advanceTimersByTime(5 * 60_000);
    failAfterEdit('two', 'Second');
    vi.advanceTimersByTime(10 * 60_000);
    expect(unsent('one')).toEqual([]);
    expect(unsent('two')).toEqual(['Second']);
    vi.advanceTimersByTime(5 * 60_000);
    expect(unsent('two')).toEqual([]);
    expect(composerDrafts.get('one')?.text).toBe('In progress');
    expect(composerDrafts.get('two')?.text).toBe('In progress');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('bounds the number of recoveries across threads and the size of retained attachments', () => {
    for (let i = 0; i < 5; i++) failAfterEdit(String(i), 'Try again');
    expect(unsent('0')).toEqual([]);
    expect(unsent('1')).toEqual(['Try again']);
    const photo = { data: 'A'.repeat(MAX_PROMPT_IMAGE_BYTES), mimeType: 'image/jpeg' };
    const selection = { items: [{ id: 0, name: 'a.jpg', photo: true, size: 100, value: photo }] };
    failAfterEdit('one', 'Older', selection);
    failAfterEdit('two', 'Newer', selection);
    expect(unsent('one')).toEqual([]);
    expect(unsent('two')).toEqual(['Newer']);
  });

  it('drops pending recovery and invalidates late failures on forget, including with a reused key', () => {
    failAfterEdit('one', 'Earlier');
    const late = submitComposerDraft('one', edit('one', 'Later'));
    edit('one', 'In progress');
    forgetDraftAttachments();
    expect(unsent('one')).toEqual([]);
    late();
    expect(unsent('one')).toEqual([]);
    expect(composerDrafts.get('one')?.text).toBe('In progress');
    expect(vi.getTimerCount()).toBe(0);
    const discarded = submitComposerDraft('one', edit('one', 'Leaving'));
    discardComposerDraft('one');
    edit('one', 'New');
    discarded();
    expect(unsent('one')).toEqual([]);
    expect(composerDrafts.get('one')?.text).toBe('New');
  });
});
