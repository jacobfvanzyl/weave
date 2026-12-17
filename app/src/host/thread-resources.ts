import type { Attachment, Content, ResourceResult, Visual } from '../../../protocol/thread/v2';
import type { Entry, NativeView } from './native-threads';
import type { AppActions, PromptAttachment, ThreadActions } from '@/app/app-controller';
import type { ContentBlock } from '@/chat/transcript-types';
import type { Material } from '@/chat/native-transcript';
import { documentName, documentUri } from '@/chat/prompt-text-files';

const utf8 = new TextEncoder();
const invalid = () => { throw Error('The saved item is incomplete or has changed.'); };
const relative = (path: string) => path.replace(/^\/work(?:\/|$)/, '').replace(/^\.\//, '');
const b64 = (bytes: Uint8Array) => {
  let result = '';
  for (let i = 0; i < bytes.length; i += 8192) result += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(result);
};

export async function sendMessage(view: NativeView, text: string, files: PromptAttachment[] = [], steer?: string) {
  const { state } = view.snapshot();
  const prompt: Content[] = text ? [{ kind: 'text', text }] : [];
  for (const file of files) {
    const id = crypto.randomUUID();
    const { mediaType, name, data } = 'resource' in file
      ? { mediaType: file.resource.mimeType || 'text/plain', name: documentName(file.resource.uri), data: b64(utf8.encode(file.resource.text)) }
      : { mediaType: file.mimeType, name: file.name || 'Photo.jpg', data: file.data };
    for (let offset = 0; offset < data.length;) {
      const chunk = data.slice(offset, offset + 96 * 1024);
      const reply = await view.resource({ kind: 'upload', id, size: data.length, name, mediaType, offset, data: chunk });
      if (reply.kind !== 'upload' || reply.next !== offset + chunk.length) return invalid();
      offset = reply.next;
    }
    prompt.push({ kind: 'attachment', id, mediaType });
  }
  const current = view.snapshot().state;
  if (!state || state.head.generation !== current?.head.generation || (steer && steer !== current.active)) return invalid();
  await view.prompt({ kind: steer ? 'steer' : 'submit', prompt }, steer);
}

async function attachment(view: NativeView, entryId: number, a: Attachment): Promise<ContentBlock> {
  const length = 4 * Math.ceil(a.bytes / 3);
  if (!a.bytes || length > 12 * 1024 * 1024) return invalid();
  let data = '';
  while (data.length < length) {
    const part = await view.resource({ kind: 'attachment', id: a.id, entryId, offset: data.length });
    if (part.kind !== 'attachment' || !part.data || part.data.length > length - data.length) return invalid();
    data += part.data;
  }
  const binary = atob(data);
  if (binary.length !== a.bytes) return invalid();
  const uri = documentUri(a.name);
  const mimeType = a.mediaType;
  if (/^image\/(?:png|jpeg|webp|gif)$/.test(mimeType)) return { type: 'image', mimeType, uri, data };
  if (/^audio\/(?:mpeg|wav|ogg)$/.test(mimeType)) return { type: 'audio', mimeType, data };
  if (/^video\/(?:webm|mp4)$/.test(mimeType)) return { type: 'resource', resource: { mimeType, uri, blob: data } };
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Uint8Array.from(binary, c => c.charCodeAt(0)));
  return { type: 'resource', resource: { mimeType, uri, text } };
}

export async function hydrate(view: NativeView, { item, cursor: { entryId } }: Entry): Promise<Material> {
  if (item.kind === 'toolEnded' && item.edit) {
    const diff = await view.resource({ kind: 'edit', entryId });
    if (diff.kind !== 'edit' || diff.path !== item.edit) return invalid();
    return { diff: { type: 'diff', path: diff.path, oldText: diff.before, newText: diff.after } };
  }
  const files = item.kind === 'input' || item.kind === 'steer' ? item.attachments
    : item.kind === 'toolEnded' && item.media ? [item.media] : undefined;
  const attachments: ContentBlock[] = [];
  for (const pick of files ?? []) attachments.push(await attachment(view, entryId, pick));
  return { attachments };
}

export type Tree = Extract<ResourceResult, { kind: 'tree' }>;

// A cache belongs to this paired view and generation alone. Never persist
// HTML in localStorage, copy it to a different client, or mask a refusal.
export function resources(view: NativeView, generation?: string) {
  const pages = new Map<number, string>();
  async function readVisual(visual: Visual) {
    const { online, state, entries } = view.snapshot();
    const { handle, revision, sha256 } = visual;
    const entry = entries.find(({ item }) => item.kind === 'toolEnded' && item.visual?.handle === handle &&
      item.visual.revision === revision && item.visual.sha256 === sha256);
    if (!entry || generation !== state?.head.generation) return invalid();
    const { entryId } = entry.cursor;
    const html = pages.get(entryId);
    if (!online && html) return { html, offline: true };
    if (!online) return invalid();
    pages.delete(entryId);
    const reply = await view.resource({ kind: 'visual', entryId, handle, revision, sha256 });
    if (reply.kind !== 'visual') return invalid();
    const bytes = utf8.encode(reply.html);
    if (bytes.length !== visual.bytes || bytes.length > 512000) return invalid();
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    if (Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') !== sha256 ||
        generation !== view.snapshot().state?.head.generation) return invalid();
    if (pages.size >= 32) pages.delete(pages.keys().next().value!);
    pages.set(entryId, reply.html);
    return { html: reply.html };
  }
  return { readVisual };
}

// File reads follow the chosen Working Tree. A published Visual belongs
// to the Thread and keeps the same identity through a resource change.
export function treeAccess(view: NativeView, expected?: string) {
  const previewFile: NonNullable<ThreadActions['previewFile']> = async (path, read) => {
    const result = await view.resource({ kind: 'file', path: relative(path), ticket: read?.ticket, expected });
    if (result.kind !== 'file' || result.path !== relative(path)) return invalid();
    return { ...result, path: '/work/' + result.path, outside: false };
  };
  const reviewChanges: NonNullable<ThreadActions['reviewChanges']> = async (source, path) => {
    const result = await view.resource({ kind: 'changes', source, path, expected });
    if (result.kind !== 'changes') return invalid();
    return result.review;
  };
  const listDirectory: AppActions['listDirectory'] = async ({ path = '/work', hidden = false }) => {
    const reply = await view.resource({ kind: 'directory', path: relative(path), hidden, expected });
    if (reply.kind !== 'directory') return invalid();
    return { ...reply, path, home: '/work' };
  };
  return { previewFile, reviewChanges, listDirectory };
}
