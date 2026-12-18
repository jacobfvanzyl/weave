import { expect, it } from 'vitest';
import type { DirectoryReply, TreeAction, TreeResult } from '../../../protocol/thread/v2';
import { encodeFile, WorkingTreeFiles } from './working-tree';

const revision = 'a'.repeat(64);
const item = { kind: 'file', path: 'work/a', size: 1, executable: false } as const;
function directory(respond: (action: TreeAction) => TreeResult) {
  return new WorkingTreeFiles(async (request): Promise<DirectoryReply> => {
    if (request.kind !== 'tree') throw Error();
    return { kind: 'tree', result: respond(request.action) };
  });
}

it('pins the entire directory to the first revision and rejects skipped, repeated or outside entries', async () => {
  const page = { kind: 'list', path: 'work', revision, items: [item], next: 1 } as const;
  const first = { ...page, items: [item] };
  const second = { ...page, items: [{ ...item, path: 'work/b' }], next: null };
  const listing = await directory((action) => {
    if (action.kind !== 'list') throw Error();
    if (!action.offset) return first;
    expect(action).toEqual({ kind: 'list', path: 'work', revision, offset: 1 });
    return second;
  }).list('work');
  expect(listing.items.map((i) => i.path)).toEqual(['work/a', 'work/b']);
  for (const bad of [
    first,
    { ...second, revision: 'b'.repeat(64) },
    { ...second, next: 4 },
    ...['other/a', 'work/../a', 'work/x/y', 'work/'].map((path) => ({ ...second, items: [{ ...item, path }] })),
  ]) {
    await expect(directory((a) => ('offset' in a && a.offset ? bad : first)).list('work')).rejects.toThrow('Invalid');
  }
});

it('keeps UTF-8, byte order mark and line endings without exposing a partial or binary file to the editor', async () => {
  const from = (raw: string) =>
    directory(() => ({
      kind: 'read',
      path: 'a',
      revision,
      data: btoa(raw),
      size: raw.length,
      offset: 0,
      next: null,
      executable: false,
    })).open('a', revision);
  const raw = '\xef\xbb\xbfA\r\n\xc3\xa9\r\n';
  const file = await from(raw);
  expect(file.text).toBe('A\né\n');
  expect(atob(encodeFile(file.text, file))).toBe(raw);
  for (const data of ['\0hello', 'A\xff', 'A\nB\r\n']) await expect(from(data)).rejects.toThrow();
  expect(encodeFile('')).toBe('');
  expect(() => encodeFile('é'.repeat(131073))).toThrow('256 KiB');
  await expect(from('x'.repeat(262145))).rejects.toThrow('256 KiB');
});

it('rejects another save receipt and treats a refusal as a refusal', async () => {
  const change = { kind: 'write', path: 'file', key: 'one', expected: revision, data: '', createOnly: true } as const;
  const saved = { kind: 'saved', key: change.key, path: change.path, revision } as const;
  for (const other of [
    { ...saved, path: 'other' },
    { ...saved, key: 'two' },
    { ...saved, revision: 'short' },
  ])
    await expect(directory(() => other).change(change)).rejects.toThrow('Invalid');
  await expect(directory(() => ({ kind: 'refused', reason: 'conflict' })).change(change)).rejects.toMatchObject({
    reason: 'conflict',
  });
});
