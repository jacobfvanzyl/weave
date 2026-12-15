import { useMemo } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Cancel01Icon, File01Icon } from '@hugeicons/core-free-icons';
import {
  Attachment, AttachmentAction, AttachmentContent, AttachmentDescription, AttachmentMedia, AttachmentTitle, AttachmentTrigger,
} from '@/components/ui/attachment';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import type { TextResourceContents } from '@/chat/transcript-types';
import { DocumentView } from '@/review/document-view';
import { documentName } from './prompt-text-files';

function describeFile(name: string, text: string) {
  const bytes = new TextEncoder().encode(text).length;
  const size = bytes < 1024 ? `${bytes} B` : `${Math.ceil(bytes / 1024)} KiB`;
  const extension = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1].toUpperCase();
  return `${extension === 'MD' ? 'Markdown' : extension || 'Text'} · ${size}`;
}

export function RemoveAttachment({ name, remove }: { name: string; remove(): void }) {
  return (
    <AttachmentAction type="button" size="icon-sm" variant="secondary"
      className="absolute -top-1 -right-1 z-20 rounded-full ring-1 ring-border pointer-coarse:size-7"
      aria-label={`Remove ${name}`} onClick={remove}>
      <HugeiconsIcon data-icon="inline-start" icon={Cancel01Icon} strokeWidth={2} />
    </AttachmentAction>
  );
}

/** Use the same compact preview before and after sending. Show text literally, including HTML and Markdown. */
export function FileAttachment({ resource, pendingName, remove }: {
  resource?: TextResourceContents;
  pendingName?: string;
  remove?(): void;
}) {
  const name = resource ? documentName(resource.uri) : pendingName ?? 'File';
  const description = useMemo(() => resource ? describeFile(name, resource.text) : 'Preparing…', [name, resource]);
  return (
    <Attachment role={remove ? 'listitem' : undefined} className="h-16 w-48 min-w-0 flex-nowrap"
      state={resource ? 'done' : 'processing'}>
      <AttachmentMedia>
        {resource ? <HugeiconsIcon icon={File01Icon} strokeWidth={1.75} /> : <Spinner aria-label={`Preparing ${name}`} />}
      </AttachmentMedia>
      <AttachmentContent className={remove ? 'pr-4' : undefined}>
        <AttachmentTitle title={name}>{name}</AttachmentTitle>
        <AttachmentDescription>{description}</AttachmentDescription>
      </AttachmentContent>
      {resource && (
        <Dialog>
          <DialogTrigger render={<AttachmentTrigger type="button" aria-label={`Preview ${name}`} />} />
          <DialogContent className="flex h-[min(42rem,calc(var(--app-height,100dvh)-2rem))] w-[min(52rem,calc(100%-1rem))] flex-col gap-2 overflow-hidden p-3 sm:max-w-none">
            <DialogTitle className="truncate pr-6" title={name}>{name}</DialogTitle>
            <DocumentView literal name={name} text={resource.text} />
          </DialogContent>
        </Dialog>
      )}
      {remove && <RemoveAttachment name={name} remove={remove} />}
    </Attachment>
  );
}
