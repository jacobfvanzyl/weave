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

it('loads one page at a time and pins all navigation to the first revision', async () => {
  const total = 4097;
  const offsets: number[] = [];
  const files = directory((action) => {
    if (action.kind !== 'list') throw Error();
    const offset = action.offset ?? 0;
    if (offsets.length) expect(action.revision).toBe(revision);
    offsets.push(offset);
    const items = Array.from({ length: Math.min(total - offset, 128) }, (_, i) => ({
      ...item,
      path: 'work/' + String(offset + i).padStart(4, '0'),
      size: i ? 0 : 256 * 1024 * 1024,
    }));
    return { kind: 'list', path: 'work', revision, items, next: offset + 128 < total ? offset + 128 : null };
  });
  let page = await files.list('work');
  expect(offsets).toEqual([0]);
  while (page.next) {
    expect(page.items).toHaveLength(128);
    page = await files.list(page.path, page.revision, page.next);
  }
  expect(offsets).toHaveLength(33);
  expect(page.items.map((i) => i.path)).toEqual(['work/4096']);
  expect(page.previous?.offset).toBe(3968);
  const back = await files.list(page.path, page.revision, page.previous);
  expect(back.items[0].path).toBe('work/3968');
  expect(back.next?.offset).toBe(4096);
});

it('rejects skipped, repeated, oversized or outside entries, including across short pages', async () => {
  const first = { kind: 'list' as const, path: 'work', revision, items: [item], next: 1 };
  const second = { ...first, items: [{ ...item, path: 'work/b' }], next: null };
  const nextPage = async (reply: TreeResult) => {
    const files = directory((action) => {
      if (action.kind !== 'list') throw Error();
      if (!action.offset) return first;
      expect(action).toEqual({ kind: 'list', path: 'work', revision, offset: 1 });
      return reply;
    });
    const start = await files.list('work');
    return files.list(start.path, start.revision, start.next);
  };
  expect((await nextPage(second)).items).toEqual(second.items);
  for (const bad of [
    first,
    { ...second, items: [] },
    { ...second, revision: 'b'.repeat(64) },
    { ...second, next: 4 },
    { ...second, items: [{ ...item, path: 'work/b' }, { ...item, path: 'work/b' }] },
    ...['other/a', 'work/../a', 'work/x/y', 'work/', 'work/A'].map((path) => ({ ...second, items: [{ ...item, path }] })),
    ...[-1, 0.1, 256 * 1024 * 1024 + 1].map((size) => ({ ...second, items: [{ ...item, path: 'work/b', size }] })),
  ]) {
    await expect(nextPage(bad)).rejects.toThrow('Invalid');
  }
});

it('compares Unicode names in the UTF-8 order returned by the server', async () => {
  const items = ['work/é', 'work/\ue000', 'work/🌲'].map((path) => ({ ...item, path }));
  const page = await directory(() => ({ kind: 'list', path: 'work', revision, items, next: null })).list('work');
  expect(page.items).toEqual(items);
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
  expect((await from('x'.repeat(262144))).size).toBe(262144);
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
