import type { PromptAttachment } from '@/app/app-controller';

/** A file is a live selection in this webview only. Only draft text goes to storage. */
export type DraftAttachment = { id: number; name: string; photo: boolean; size: number }
  & ({ file: File } | { value: PromptAttachment });
export type AttachmentSelection = { items: DraftAttachment[]; error?: string };
export type UnsentMessage = { id: number; text: string; items: DraftAttachment[]; expires: number };

export type ComposerDraft = {
  revision: number;
  text: string;
  selection?: AttachmentSelection;
  /** Invalidated when this draft is discarded or its Dispatcher changes. */
  scope?: symbol;
  unsent?: UnsentMessage[];
};

const STORAGE_KEY = 'weave.composerDrafts';

/**
 * Drafts by thread, kept in the web view's storage too: iOS may discard the web view while the
 * app is in the background, and the draft should be there when it comes back.
 */
function storedDrafts(): Map<string, ComposerDraft> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}');
    if (typeof parsed !== 'object' || parsed === null) return new Map();
    return new Map(Object.entries(parsed).flatMap(([key, text]) => typeof text === 'string' ? [[key, { revision: 0, text }]] : []));
  } catch {
    return new Map();
  }
}

function store() {
  try {
    const texts = Object.fromEntries([...composerDrafts].flatMap(([key, { text }]) => text ? [[key, text]] : []));
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(texts));
  } catch {
    // Full or unavailable: the draft is kept in memory still.
  }
}

export const composerDrafts = storedDrafts();
export const composerDraftListeners = new Map<string, Set<(draft: ComposerDraft) => void>>();

export const writeComposerDraft = (key: string, draft: ComposerDraft) => {
  const previous = composerDrafts.get(key);
  composerDrafts.set(key, draft);
  if (previous?.text !== draft.text) store();
  composerDraftListeners.get(key)?.forEach((listener) => listener(draft));
};

export function discardComposerDraft(key: string) {
  composerDrafts.delete(key);
  store();
}

export function moveComposerDraft(from: string, to: string) {
  const draft = composerDrafts.get(from);
  if (draft) writeComposerDraft(to, draft);
  discardComposerDraft(from);
}

// Keep recent failures in this webview only. Limit both the number and the combined
// size of the strings (including encoded photos) across all threads.
const MAX_UNSENT = 4;
const MAX_UNSENT_CHARS = 24 * 1024 * 1024;
const KEEP_UNSENT_MS = 15 * 60_000;
let nextUnsentId = 0;
let expiry: ReturnType<typeof setTimeout> | undefined;

function trimUnsent() {
  clearTimeout(expiry);
  const now = Date.now();
  const messages = [...composerDrafts.values()].flatMap((draft) => draft.unsent ?? []).sort((a, b) => b.id - a.id);
  const keep = new Set<UnsentMessage>();
  let remaining = MAX_UNSENT_CHARS;
  for (const message of messages) {
    if (keep.size === MAX_UNSENT || now >= message.expires) continue;
    let size = message.text.length;
    for (const item of message.items) {
      if ('value' in item) size += 'data' in item.value ? item.value.data.length : item.value.resource.text.length;
    }
    if (size > remaining) continue;
    keep.add(message);
    remaining -= size;
  }
  for (const [key, draft] of composerDrafts) {
    if (!draft.unsent?.some((message) => !keep.has(message))) continue;
    writeComposerDraft(key, { ...draft, unsent: draft.unsent.filter((message) => keep.has(message)) });
  }
  if (keep.size) expiry = setTimeout(trimUnsent, Math.min(...[...keep].map(({ expires }) => expires)) - now);
}

/** Clear just this message. A rejection restores it unless the person has edited the
 * composer since, in which case they choose whether to add it to their new draft. */
export function submitComposerDraft(key: string, draft: ComposerDraft) {
  const { text, selection, scope = Symbol() } = draft;
  const revision = draft.revision + 1;
  writeComposerDraft(key, { revision, scope, text: '', unsent: draft.unsent });
  return function restore() {
    const current = composerDrafts.get(key);
    if (!current || current.scope !== scope) return;
    if (current.revision === revision) {
      const restored = { ...current, revision: revision + 1, text, selection };
      writeComposerDraft(key, restored);
      return restored;
    }
    const message = { id: nextUnsentId++, text, items: selection?.items ?? [], expires: Date.now() + KEEP_UNSENT_MS };
    // Keeping or dismissing an older message mustn't count as editing a later send.
    writeComposerDraft(key, { ...current, unsent: [message, ...(current.unsent ?? [])] });
    trimUnsent();
  };
}

/**
 * Drop file handles and prepared bytes when the device forgets or changes its Dispatcher.
 * Replace even a just-cleared draft so a late failed send can't reattach it after a switch.
 */
export function forgetDraftAttachments() {
  clearTimeout(expiry);
  for (const [key, { revision, text }] of composerDrafts) {
    writeComposerDraft(key, { revision: revision + 1, text });
  }
}
