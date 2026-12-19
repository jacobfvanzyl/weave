import type {
  DirectoryReply,
  DirectoryRequest,
  TreeAction,
  TreeEntry,
  TreeRefusal,
  TreeResult,
} from '../../../protocol/thread/v2';

type Send = (request: DirectoryRequest) => Promise<DirectoryReply>;
type Change = Extract<TreeAction, { key: string }>;
// Keep one boundary per visited page. A directory may have thousands of
// pages, and the service can return a short page before the last one.
type Position = { offset: number; after?: string; previous?: Position };
export type Listing = {
  path: string;
  revision: string;
  items: TreeEntry[];
  offset: number;
  previous?: Position;
  next?: Position;
};
export type FileContents = {
  path: string;
  text: string;
  newline: string;
  bom: boolean;
  revision: string;
  size: number;
};
export type TreeDownload = (
  file: { path: string; revision: string; size: number; project?:string },
  progress: (received: number) => void,
  signal: AbortSignal,
) => Promise<void>;
export const editorLimit = 256 * 1024;
const maxEntries = 262_144;
const maxFileSize = 256 * 1024 * 1024;
const reasons: Record<TreeRefusal, string> = {
  conflict: 'The Working Tree changed. Your edit has not replaced the newer version.',
  missing: 'This file or revision is missing.',
  forbidden: 'That path must stay local.',
  invalid: 'Check the path and file type.',
  limit: 'This change exceeds the file or Working Tree limit.',
  unavailable: 'Could not confirm the result. Check the connection and retry the same request.',
};

export class FileRefusal extends Error {
  readonly reason: TreeRefusal;
  constructor(reason: TreeRefusal) {
    super(reasons[reason]);
    this.reason = reason;
  }
}

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid Working Tree response.');
}
function validPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= 512 &&
    !/[\\\p{Cc}]/u.test(path) &&
    path.split('/').every((p) => p !== '' && p !== '.' && p !== '..')
  );
}
export function encodeFile(text: string, original?: FileContents) {
  const normal = text.replace(/\r\n?/g, '\n').replaceAll('\n', original?.newline ?? '\n');
  const bytes = new TextEncoder().encode((original?.bom ? '\ufeff' : '') + normal);
  if (bytes.length > editorLimit) throw Error('Save a text file of 256 KiB or less.');
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

const validRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validSize = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= maxFileSize;

// Both directory implementations order siblings by UTF-8 bytes. Check that
// order across page boundaries too, without retaining all the preceding names.
const encoder = new TextEncoder();
function follows(previous: Uint8Array, current: Uint8Array) {
  const length = Math.min(previous.length, current.length);
  for (let i = 0; i < length; ++i) {
    if (previous[i] !== current[i]) return previous[i] < current[i];
  }
  return previous.length < current.length;
}

// The paired directory owns file access. As with a Thread, don't retry an
// unconfirmed mutation automatically or consult a different pairing.
export class WorkingTreeFiles {
  readonly #send: Send;
  constructor(send: Send) {
    this.#send = send;
  }

  async #request(action: TreeAction): Promise<Exclude<TreeResult, { kind: 'refused' }>> {
    const reply = await this.#send({ kind: 'tree', action });
    check(reply.kind === 'tree' && reply.result);
    const result = reply.result;
    if (result.kind === 'refused') {
      check(Object.hasOwn(reasons, result.reason));
      throw new FileRefusal(result.reason);
    }
    check(validRevision(result.revision));
    return result;
  }

  async list(path = '', revision?: string, position: Position = { offset: 0 }): Promise<Listing> {
    const { offset, previous, after } = position;
    check(Number.isSafeInteger(offset) && offset >= 0 && offset < maxEntries);
    check(!offset || (validRevision(revision) && after));
    const result = await this.#request({ kind: 'list', path: path || undefined, revision, offset });
    check(result.kind === 'list' && result.path === path && (revision === undefined || revision === result.revision));
    const { items, next } = result;
    check(Array.isArray(items) && items.length <= 128 && (!offset || items.length));
    const end = offset + items.length;
    check(end <= maxEntries && (next === null || (items.length && next === end && next < maxEntries)));
    const prefix = path ? path + '/' : '';
    let boundary = encoder.encode(after ?? '');
    for (const item of items) {
      check(
        item &&
          validPath(item.path) &&
          item.path.startsWith(prefix) &&
          !item.path.slice(prefix.length).includes('/'),
      );
      check(
        item.kind === 'directory' ||
          (item.kind === 'file' && validSize(item.size) && typeof item.executable === 'boolean'),
      );
      const current = encoder.encode(item.path);
      check(follows(boundary, current));
      boundary = current;
    }
    return {
      path,
      revision: result.revision,
      offset,
      items,
      previous,
      next: next === null ? undefined : { offset: next, after: items[items.length - 1].path, previous: position },
    };
  }

  async open(path: string, revision: string): Promise<FileContents> {
    const r = await this.#request({ kind: 'read', path, revision });
    check(r.kind === 'read' && r.revision === revision && r.path === path && r.offset === 0 && validSize(r.size));
    if (r.size > editorLimit) throw Error('This file is over 256 KiB. Use weave tree read for the complete file.');
    check(r.next === null && typeof r.data === 'string' && r.data.length <= 349528);
    let text: string;
    try {
      const raw = atob(r.data);
      check(btoa(raw) === r.data && raw.length === r.size);
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        Uint8Array.from(raw, (c) => c.charCodeAt(0)),
      );
      check(!text.includes('\0'));
    } catch {
      throw Error('Only UTF-8 text files can be edited here.');
    }
    const bom = text.startsWith('\ufeff');
    if (bom) text = text.slice(1);
    const newline = text.match(/\r\n|\r|\n/)?.[0] ?? '\n';
    if (text.split(newline).some((s) => /[\r\n]/.test(s)))
      throw Error('Mixed line endings. Use weave tree read to keep the original bytes.');
    return { path, text: text.replace(/\r\n?/g, '\n'), bom, newline, revision, size: r.size };
  }

  async change(action: Change) {
    if (!validPath(action.path) || (action.kind === 'rename' && !validPath(action.to)))
      throw Error('Use a relative file path.');
    const r = await this.#request(action);
    check(
      r.kind === 'saved' && r.key === action.key && r.path === (action.kind === 'rename' ? action.to : action.path),
    );
    return r;
  }
}
