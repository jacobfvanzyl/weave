import { useState } from 'react';
import type { ContentBlock } from '@/chat/transcript-types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  AiAudioIcon,
  AiFile01Icon,
  Link01Icon,
} from '@hugeicons/core-free-icons';
import {
  Attachment,
  AttachmentContent,
  AttachmentDescription,
  AttachmentMedia,
  AttachmentTitle,
} from '@/components/ui/attachment';
import { LinkConfirmation } from '@/components/external-link';
import { FileLink } from '@/markdown/file-links';
import { reference } from '@/markdown/file-reference';
import { MessageResponse } from '@/components/ai-elements/message';
import { ImageGallery, type Picture } from './image-gallery';
import { EmbeddedFile } from '@/review/file-contents';
import { FileAttachment } from './file-attachment';
import { ATTACHMENT_URI } from './prompt-text-files';

const fileName = (uri: string) => {
  const tail = uri.split('/').filter(Boolean).at(-1);
  return tail || uri;
};

export const coalesceContentBlocks = (blocks: ContentBlock[]): ContentBlock[] => {
  const result: ContentBlock[] = [];
  for (const block of blocks) {
    const previous = result.at(-1);
    if (previous?.type === 'text' && block.type === 'text') {
      result[result.length - 1] = {
        ...previous,
        text: previous.text + block.text,
      };
    } else {
      result.push(block);
    }
  }
  return result;
};

function ResourceAttachment({ block }: { block: Extract<ContentBlock, { type: 'resource_link' }> }) {
  const [confirm, setConfirm] = useState(false);
  const file = reference(block.uri);
  return (
    <Attachment size="sm">
      <AttachmentMedia>
        <HugeiconsIcon icon={Link01Icon} strokeWidth={1.75} />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>
          {file ? <FileLink file={file}>{block.title || block.name}</FileLink> : <a
            className="underline-offset-4 hover:underline"
            href={block.uri}
            onClick={(event) => { event.preventDefault(); setConfirm(true); }}
            rel="noreferrer"
            target="_blank"
          >
            {block.title || block.name}
          </a>}
          {confirm && <LinkConfirmation isOpen url={block.uri} onClose={() => setConfirm(false)} />}
        </AttachmentTitle>
        <AttachmentDescription>
          {block.description || block.mimeType || block.uri}
        </AttachmentDescription>
      </AttachmentContent>
    </Attachment>
  );
}

function EmbeddedResourceView({ block }: { block: Extract<ContentBlock, { type: 'resource' }> }) {
  const resource = block.resource;
  if ('text' in resource) {
    if (resource.uri.startsWith(ATTACHMENT_URI)) return <FileAttachment resource={resource} />;
    return (
      <div className="overflow-hidden rounded-md border bg-card">
        <div className="flex items-center gap-2 border-b px-2 py-1 text-xs text-muted-foreground">
          <HugeiconsIcon icon={AiFile01Icon} strokeWidth={1.75} className="size-3" />
          <span className="truncate">{fileName(resource.uri)}</span>
          {resource.mimeType && <span className="ml-auto">{resource.mimeType}</span>}
        </div>
        <pre className="overflow-x-auto p-2 font-mono text-xs/relaxed whitespace-pre-wrap">
          {resource.text}
        </pre>
      </div>
    );
  }

  return (
    <Attachment size="sm" className="w-full max-w-lg">
      <AttachmentMedia>
        <HugeiconsIcon icon={AiFile01Icon} strokeWidth={1.75} />
      </AttachmentMedia>
      <AttachmentContent>
        <AttachmentTitle>{fileName(resource.uri)}</AttachmentTitle>
        <EmbeddedFile name={fileName(resource.uri)} data={resource.blob} />
      </AttachmentContent>
    </Attachment>
  );
}

function picture(block: Extract<ContentBlock, { type: 'image' }>): Picture {
  return { src: 'data:' + block.mimeType + ';base64,' + block.data, name: block.uri ? fileName(block.uri) : 'Image', data: block.data };
}

/** A content block; `isStreaming` while it is the end of a message still arriving. */
export function ContentBlockView({ block, isStreaming = false }: { block: ContentBlock; isStreaming?: boolean }) {
  switch (block.type) {
    case 'text':
      return (
        <MessageResponse isAnimating={isStreaming}>
          {block.text}
        </MessageResponse>
      );
    case 'image':
      return <ImageGallery pictures={[picture(block)]} />;
    case 'audio':
      return (
        <Attachment size="sm" className="w-full max-w-sm">
          <AttachmentMedia>
            <HugeiconsIcon icon={AiAudioIcon} strokeWidth={1.75} />
          </AttachmentMedia>
          <AttachmentContent>
            <AttachmentTitle>Audio</AttachmentTitle>
            <EmbeddedFile name={'Audio.' + (block.mimeType.split('/')[1]?.match(/^[a-z0-9]+/i)?.[0] ?? 'bin')} data={block.data} audio={block.mimeType} />
          </AttachmentContent>
        </Attachment>
      );
    case 'resource_link':
      return <ResourceAttachment block={block} />;
    case 'resource':
      return <EmbeddedResourceView block={block} />;
  }
}

/** A message's blocks; `isStreaming` while more of it is arriving, which only its last block can take. */
export function ContentBlocksView({ blocks, isStreaming = false, prompt = false }: {
  blocks: ContentBlock[];
  isStreaming?: boolean;
  prompt?: boolean;
}) {
  const renderBlocks = coalesceContentBlocks(blocks);
  const groups: (Exclude<ContentBlock, { type: 'image' }> | Picture[])[] = [];
  const attachments: Picture[] = [];
  for (const block of renderBlocks) {
    const previous = groups.at(-1);
    if (block.type !== 'image') groups.push(block);
    else if (prompt) attachments.push(picture(block));
    else if (Array.isArray(previous)) previous.push(picture(block));
    else groups.push([picture(block)]);
  }
  return (
    <div className="flex min-w-0 flex-col gap-2">
      {groups.map((block, index) => Array.isArray(block)
        ? <ImageGallery key={index} pictures={block} />
        : prompt && block.type === 'text' ? (
          // A prompt can itself be an example of syntax, including broken Markdown.
          <div key={index} data-slot="message-response" dir="auto"
            className="text-sm/relaxed whitespace-pre-wrap [overflow-wrap:anywhere] [unicode-bidi:plaintext]">{block.text}</div>
        ) : (
          <ContentBlockView key={index} block={block} isStreaming={isStreaming && index === groups.length - 1} />
        ))}
      {attachments.length > 0 && <ImageGallery small pictures={attachments} />}
    </div>
  );
}
