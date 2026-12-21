import { expect, it, vi } from 'vitest';
import type { DirectoryReply, DirectoryRequest, TreeLibraryResult } from '../../../protocol/thread/v2';
import { ProjectDirectory } from './cloud-projects';
import { directoryWork, filterWork } from '../session/work-index';

const base = { name: 'Files', createdAt: 10, version: 1 };
const tree = { ...base, id: 'p-' + 'a'.repeat(20), project: null };
const group = { ...base, id: 'g-' + 'b'.repeat(20), name: 'Studio' };
const threadId = 'wt-d_' + 'z'.repeat(20);
const listing = {
  kind: 'list',
  projects: [group],
  trees: [tree],
  links: [{ threadId, tree: tree.id }],
} as const;
const menu = (): TreeLibraryResult =>
  structuredClone({ ...listing, projects: [group], trees: [tree], links: [...listing.links] });
const reply = (result: TreeLibraryResult): DirectoryReply => ({ kind: 'library', result });
const modern = () => true;

it('groups alone can have zero trees and search keeps tree IDs and project counts separate', async () => {
  const client = new ProjectDirectory(async () => reply(menu()), vi.fn(), modern);
  await client.refresh();
  const inventory = client.get()!;
  expect(inventory.threads.get(threadId)).toEqual(tree);
  expect(inventory.byId.get(group.id)).toBeUndefined();
  const rows = directoryWork([], undefined, undefined, undefined, [], true, true, inventory);
  expect(filterWork(rows, ['type:tree'], new Set())).toMatchObject([
    { kind: 'Tree', key: tree.id, detail: expect.stringContaining('No Project') },
  ]);
  expect(filterWork(rows, ['type:project'], new Set())).toMatchObject([
    { kind: 'Project', key: group.id, detail: expect.stringContaining('0 Working Trees') },
  ]);
});

it('rejects a foreign receipt, a missing Project and stale bindings without replacing the directory', async () => {
  let next = menu();
  const send = vi.fn(async (_request: DirectoryRequest) => reply(next));
  const client = new ProjectDirectory(send, vi.fn(), modern);
  await client.refresh();
  const original = client.get();
  next = { kind: 'thread', threadId, tree: tree.id };
  await expect(client.createThread('a')).rejects.toThrow('does not match');
  expect(send).toHaveBeenLastCalledWith({
    kind: 'library',
    action: { kind: 'thread', key: 'a', tree: null },
  });
  next = { ...listing, projects: [], trees: [{ ...tree, project: group.id }], links: [] };
  await expect(client.refresh()).rejects.toThrow('organization');
  next = { ...listing, projects: [], trees: [tree], links: [{ threadId, tree: 'working' }] };
  await expect(client.refresh()).rejects.toThrow('binding');
  next = { kind: 'tree', tree: { ...tree, version: 2, id: 'working', name: 'Changed' } };
  await expect(
    client.change({ kind: 'renameTree', tree: tree.id, expected: 1, name: 'Changed', key: 'test' }),
  ).rejects.toThrow();
  expect(client.get()).toBe(original);
});

it('an edit receipt cannot roll back a newer label from another device', async () => {
  const later = { ...tree, version: 3, name: 'Final' };
  const send = vi.fn(async (request: DirectoryRequest) =>
    reply(
      request.kind === 'library' && request.action.kind === 'list'
        ? { ...listing, projects: [], links: [], trees: [later] }
        : { kind: 'tree', tree: { ...tree, name: 'Proposed', version: 2 } },
    ),
  );
  const directory = new ProjectDirectory(send, vi.fn(), modern);
  expect(
    await directory.change({ kind: 'renameTree', key: 'a', tree: tree.id, name: 'Proposed', expected: 1 }),
  ).toBe(tree.id);
  expect(directory.get()?.byId.get(tree.id)).toEqual(later);
});

it('keeps the original read path and existing IDs for older Dispatchers', async () => {
  const send = vi.fn(async (_request: DirectoryRequest): Promise<DirectoryReply> => ({
    kind: 'projects',
    projects: [tree],
    links: [{ threadId, project: tree.id }],
  }));
  const directory = new ProjectDirectory(send, vi.fn());
  await directory.refresh();
  expect(send).toHaveBeenCalledWith({ kind: 'projects' });
  expect(directory.get()?.threads.get(threadId)).toEqual(tree);
  await expect(directory.createThread('one')).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
});
