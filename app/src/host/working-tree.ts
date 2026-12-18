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
export type Listing = { path: string; revision: string; items: TreeEntry[] };
export type FileContents = {
  path: string;
  text: string;
  newline: string;
  bom: boolean;
  revision: string;
  size: number;
};
const chunk = 256 * 1024;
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
  if (bytes.length > chunk) throw Error('Save a text file of 256 KiB or less.');
  let raw = '';
  for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

const validRevision = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const validSize = (value: number) => Number.isSafeInteger(value) && value >= 0 && value <= 8 * 1024 * 1024;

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

  async list(path = '', revision?: string): Promise<Listing> {
    const items: TreeEntry[] = [];
    const seen = new Set<string>();
    const prefix = path ? path + '/' : '';
    for (;;) {
      const result = await this.#request({ kind: 'list', path: path || undefined, revision, offset: items.length });
      check(result.kind === 'list' && result.path === path && (!revision || revision === result.revision));
      check(Array.isArray(result.items) && result.items.length <= 128 && items.length + result.items.length <= 4096);
      revision = result.revision;
      for (const item of result.items) {
        check(
          item &&
            validPath(item.path) &&
            item.path.startsWith(prefix) &&
            !item.path.slice(prefix.length).includes('/') &&
            !seen.has(item.path),
        );
        check(
          item.kind === 'directory' ||
            (item.kind === 'file' && validSize(item.size) && typeof item.executable === 'boolean'),
        );
        seen.add(item.path);
        items.push(item);
      }
      if (result.next === null) break;
      check(result.items.length && result.next === items.length);
    }
    items.sort(
      (a, b) => Number(b.kind === 'directory') - Number(a.kind === 'directory') || a.path.localeCompare(b.path),
    );
    return { path, revision, items };
  }

  async open(path: string, revision: string): Promise<FileContents> {
    const r = await this.#request({ kind: 'read', path, revision });
    check(r.kind === 'read' && r.revision === revision && r.path === path && r.offset === 0 && validSize(r.size));
    if (r.size > chunk) throw Error('This file is over 256 KiB. Use weave tree read for the complete file.');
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
