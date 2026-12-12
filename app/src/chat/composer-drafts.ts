import type { PromptAttachment } from '@/app/app-controller';

/** A file is a live selection in this webview only. Only draft text goes to storage. */
export type DraftAttachment = { id: number; name: string; photo: boolean; size: number }
  & ({ file: File } | { value: PromptAttachment });
export type AttachmentSelection = { items: DraftAttachment[]; error?: string };

export type ComposerDraft = {
  revision: number;
  text: string;
  selection?: AttachmentSelection;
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

/**
 * Drop file handles and prepared bytes when the device forgets or changes its Dispatcher.
 * Replace even a just-cleared draft so a late failed send can't reattach it after a switch.
 */
export function forgetDraftAttachments() {
  for (const [key, { revision, text }] of composerDrafts) {
    writeComposerDraft(key, { revision: revision + 1, text });
  }
}
