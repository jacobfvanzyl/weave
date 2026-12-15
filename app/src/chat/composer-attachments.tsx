import { memo, useCallback, useEffect, useRef, useState, type ClipboardEvent, type DragEvent } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Attachment01Icon, File01Icon, ImageAdd01Icon } from '@hugeicons/core-free-icons';
import type { PromptAttachment, PromptImage } from '@/app/app-controller';
import { Attachment, AttachmentGroup, AttachmentMedia, AttachmentTrigger } from '@/components/ui/attachment';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Spinner } from '@/components/ui/spinner';
import { composerDrafts, writeComposerDraft, type DraftAttachment as Item, type AttachmentSelection as Selection, type ComposerDraft } from './composer-drafts';
import { FileAttachment, RemoveAttachment } from './file-attachment';
import { imagesSize, MAX_PROMPT_IMAGE_BYTES, promptImage } from './prompt-images';
import {
  attachmentName, distinctName, documentName, documentUri, MAX_PROMPT_ATTACHMENTS, MAX_PROMPT_TEXT_BYTES, MAX_TEXT_FILE_BYTES, promptTextFile,
} from './prompt-text-files';

const prepared = (items: Item[]) => items.flatMap((item) => 'value' in item ? [item.value] : []);
const unsupportedPhoto = "This agent doesn't accept photos.";
const unsupportedFile = "This agent doesn't accept text files.";
const tooMany = `Attach up to ${MAX_PROMPT_ATTACHMENTS} files and photos per message.`;
// The selection may have been restored after this composer mounted.
const nextId = (items: Item[]) => items.reduce((id, item) => Math.max(id, item.id + 1), 0);

function selectionLimit(items: Item[]) {
  if (items.length > MAX_PROMPT_ATTACHMENTS) return tooMany;
  const bytes = items.reduce((total, item) => total + (item.photo ? 0 : item.size), 0);
  if (bytes > MAX_PROMPT_TEXT_BYTES) return 'Attach up to 1 MiB of text files per message.';
}

function finish(current: Selection, pending: Item, value?: PromptAttachment, failure?: string): Selection {
  if (!current.items.includes(pending)) return current;
  const reject = (error: string) => ({ items: current.items.filter((item) => item !== pending), error });
  if (!value) return reject(failure ?? "Couldn't prepare this attachment.");
  if ('resource' in value) {
    const names = new Set<string>();
    for (const item of current.items) {
      if (item === pending || !('value' in item) || !('resource' in item.value)) continue;
      const { resource } = item.value;
      if (item.name === pending.name && resource.text === value.resource.text) {
        return reject(`“${pending.name}” is already attached.`);
      }
      names.add(documentName(resource.uri));
    }
    const name = distinctName(documentName(value.resource.uri), names);
    value = { resource: { ...value.resource, uri: documentUri(name) } };
  } else {
    const images = prepared(current.items.filter((item) => item !== pending)).filter((item): item is PromptImage => 'data' in item);
    if (imagesSize([...images, value]) > MAX_PROMPT_IMAGE_BYTES) {
      return reject('Those photos are too large to send in one message. Send fewer at a time.');
    }
  }
  const { id, name, photo, size } = pending;
  const ready = { id, name, photo, size, value };
  return { ...current, items: current.items.map((item) => item === pending ? ready : item) };
}

/** Add an unsent message as a whole, reusing the picker's limits and file naming.
 * A rejected merge leaves both sets of files where they were. */
export function addUnsentFiles(current: Item[], saved: Item[]): Selection {
  const error = selectionLimit([...current, ...saved]);
  if (error) return { items: current, error };
  let items = current;
  for (const item of saved) {
    if (!('value' in item)) return { items: current, error: 'Wait for the attachments to finish preparing.' };
    const added = { ...item, id: nextId(items) };
    const result = finish({ items: [...items, added] }, added, item.value);
    if (result.error) return { items: current, error: result.error };
    items = result.items;
  }
  return { items };
}

type Pending = Extract<Item, { file: File }>;

async function prepare(item: Pending): Promise<{ value?: PromptAttachment; error?: string }> {
  try {
    const value = item.photo ? await promptImage(item.file) : { resource: await promptTextFile(item.file) };
    return { value };
  } catch (error) {
    return { error: !item.photo && error instanceof Error ? error.message : "Couldn't prepare that photo. Try a different image." };
  }
}

/**
 * Read small documents together (at most 1 MiB) and decode camera-size photos one at a time.
 * A completion replaces its own placeholder, never a removed file or a new draft.
 */
export function useComposerAttachments(key: string, draft: ComposerDraft, images: boolean, documents: boolean) {
  const [dragging, setDragging] = useState(false);
  const { items, error } = draft.selection ?? { items: [] };
  // A decode can finish long after the person typed or moved to another Block. Amend
  // the latest draft, and let its revision guard the whole message on a send failure.
  const setSelection = useCallback((update: (before: Selection) => Selection) => {
    const current = composerDrafts.get(key) ?? { revision: 0, text: '' };
    const selection = update(current.selection ?? { items: [] });
    if (selection !== current.selection) {
      writeComposerDraft(key, { ...current, revision: current.revision + 1, selection });
    }
  }, [key]);
  // If a file is removed while another is loading, reuse the remaining reads. A new
  // selection of the same file gets a new placeholder, so it starts its own read.
  const [reads] = useState(() => new WeakMap<Pending, ReturnType<typeof prepare>>());
  const pending = items.find((item) => 'file' in item);
  const blocked = items.find((item) => item.photo ? !images : !documents);
  const enabled = pending?.photo ? images : documents;

  useEffect(() => {
    if (!pending || !enabled) return;
    let cancelled = false;
    const batch = pending.photo ? [pending] : items.filter((item): item is Pending => !item.photo && 'file' in item);
    const results = batch.map((item) => {
      const read = reads.get(item) ?? prepare(item);
      reads.set(item, read);
      return read;
    });
    // Commit one draft revision, in selection order, regardless of read order.
    void Promise.all(results).then((prepared) => {
      if (cancelled) return;
      setSelection((current) => prepared.reduce((selection, { value, error }, i) =>
        finish(selection, batch[i], value, error), current));
    });
    return () => { cancelled = true; };
  }, [items, pending, enabled, reads, setSelection]);

  const report = (message: string) => setSelection((current) => ({ ...current, error: message }));
  const add = (files: FileList | readonly File[] | null) => {
    if (!files?.length) return;
    if (files.length > MAX_PROMPT_ATTACHMENTS) return report(tooMany);
    const added = [...files].map((file) => ({
      name: attachmentName(file.name), photo: file.type.startsWith('image/'), size: file.size, file,
    }));
    for (const item of added) {
      if (item.photo && !images) return report(unsupportedPhoto);
      if (!item.photo && !documents) return report(images ? 'This agent only accepts photos. Choose image files to attach.' : unsupportedFile);
      if (!item.photo && item.size > MAX_TEXT_FILE_BYTES) return report('Choose a text file up to 256 KiB.');
    }
    setSelection((current) => {
      const first = nextId(current.items);
      const items = [...current.items, ...added.map((item, i) => ({ ...item, id: first + i }))];
      const error = selectionLimit(items);
      return error ? { ...current, error } : { items };
    });
  };

  const remove = useCallback((id: number) => {
    setSelection((current) => ({ items: current.items.filter((item) => item.id !== id) }));
  }, [setSelection]);

  return {
    items,
    ready: prepared(items),
    preparing: !!pending,
    blocked: !!blocked,
    dragging,
    dropLabel: documents ? (images ? 'Drop photos or text files to attach' : 'Drop text files to attach')
      : images ? 'Drop photos to attach' : "This agent doesn't accept attachments.",
    error: blocked ? `${blocked.photo ? unsupportedPhoto : unsupportedFile} Remove them to send this message.` : error,
    add,
    remove,
    dismiss: () => setSelection((current) => ({ items: current.items })),
    onPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
      const { files } = event.clipboardData;
      if (!files?.length) return;
      // Let ordinary text paste normally. Local document reads need an explicit pick or drop.
      if (!event.clipboardData.getData('text/plain')) event.preventDefault();
      if ([...files].some((file) => !file.type.startsWith('image/'))) {
        return report(documents ? 'Choose or drop text files to attach them.' : unsupportedFile);
      }
      add(files);
    },
    onDragOver(event: DragEvent) {
      if (!event.dataTransfer.types.includes('Files')) return;
      event.preventDefault();
      setDragging(true);
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false);
    },
    onDrop(event: DragEvent) {
      setDragging(false);
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      add(event.dataTransfer.files);
    },
  };
}

// Avoid rebuilding megabytes of image data URLs while the person types.
export const ComposerAttachments = memo(function ComposerAttachments({ items, remove }: Pick<ReturnType<typeof useComposerAttachments>, 'items' | 'remove'>) {
  if (!items.length) return null;
  const label = items.some((item) => !item.photo) ? 'Attached files' : 'Attached photos';
  return (
    <AttachmentGroup role="list" aria-label={label} className="gap-2 px-3 pt-3 pb-0">
      {items.map((item, index) => {
        const value = 'value' in item ? item.value : undefined;
        const onRemove = () => remove(item.id);
        if (!item.photo) {
          return <FileAttachment key={item.id} pendingName={item.name}
            resource={value && 'resource' in value ? value.resource : undefined} remove={onRemove} />;
        }
        const image = value && 'data' in value ? value : undefined;
        const title = image?.name || item.name || `Photo ${index + 1}`;
        const src = image ? `data:${image.mimeType};base64,${image.data}` : undefined;
        return (
          <Attachment key={item.id} role="listitem" orientation="vertical" className="w-16"
            state={image ? 'done' : 'processing'}>
            <AttachmentMedia variant="image">
              {src ? <img alt={title} src={src} /> : <Spinner aria-label={`Preparing ${title}`} />}
            </AttachmentMedia>
            {src && (
              <Dialog>
                <DialogTrigger render={<AttachmentTrigger type="button" aria-label={`Preview ${title}`} />} />
                <DialogContent className="w-[min(48rem,calc(100%-2rem))] max-w-none p-2 sm:max-w-none">
                  <DialogTitle className="sr-only">{title}</DialogTitle>
                  <img alt={title} src={src} className="max-h-[80vh] w-full rounded-md object-contain" />
                </DialogContent>
              </Dialog>
            )}
            <RemoveAttachment name={title} remove={onRemove} />
          </Attachment>
        );
      })}
    </AttachmentGroup>
  );
});

export function AttachmentPicker({ images, documents, add }: {
  images: boolean;
  documents: boolean;
  add(files: FileList | null): void;
}) {
  const photos = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);
  if (!images && !documents) return null;
  const onChange = ({ currentTarget }: React.ChangeEvent<HTMLInputElement>) => {
    add(currentTarget.files);
    currentTarget.value = '';
  };
  const label = documents ? (images ? 'Attach files' : 'Attach text files') : 'Attach photos';
  const button = (
    <Button type="button" size="icon-lg" variant="ghost" className="rounded-full pointer-coarse:size-10"
      aria-label={label} title={label} onClick={images && documents ? undefined : () => (images ? photos : files).current?.click()}>
      <HugeiconsIcon data-icon="inline-start" icon={documents ? Attachment01Icon : ImageAdd01Icon} strokeWidth={1.75} />
    </Button>
  );
  return (
    <>
      {images && <input ref={photos} type="file" accept="image/*" multiple hidden aria-label="Photos to attach" onChange={onChange} />}
      {documents && <input ref={files} type="file" multiple hidden aria-label="Text files to attach" onChange={onChange} />}
      {images && documents ? (
        <DropdownMenu>
          <DropdownMenuTrigger render={button} />
          <DropdownMenuContent side="top" sideOffset={6} className="w-56">
            <DropdownMenuItem onClick={() => photos.current?.click()} className="pointer-coarse:min-h-11">
              <HugeiconsIcon icon={ImageAdd01Icon} strokeWidth={1.75} />Attach photos
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => files.current?.click()} className="pointer-coarse:min-h-11"
              aria-label="Attach text or code files" aria-description="UTF-8, up to 256 KiB per file">
              <HugeiconsIcon icon={File01Icon} strokeWidth={1.75} />
              <span>Attach text or code files<span className="block text-muted-foreground">UTF-8 · Up to 256 KiB per file</span></span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : button}
    </>
  );
}
