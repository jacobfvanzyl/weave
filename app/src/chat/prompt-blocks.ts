import type { PromptAttachment, QueuedPrompt } from '@/app/app-controller';
import type { ContentBlock } from '@/chat/transcript-types';

/** The text comes first, then the person's attachments in selection order. */
export function promptBlocks(text: string, attachments: PromptAttachment[] = []): ContentBlock[] {
  const blocks: ContentBlock[] = text ? [{ type: 'text', text }] : [];
  for (const item of attachments) {
    blocks.push('resource' in item
      ? { type: 'resource', resource: item.resource }
      : { type: 'image', mimeType: item.mimeType, data: item.data });
  }
  return blocks;
}

/** The part of a Host queue entry the composer shows. Never fold document contents into the prompt text. */
export function queuedContent(blocks: ContentBlock[]): Pick<QueuedPrompt, 'text' | 'attachments'> {
  const text: string[] = [];
  const attachments: PromptAttachment[] = [];
  for (const block of blocks) {
    if (block.type === 'text') text.push(block.text);
    if (block.type === 'image') attachments.push({ mimeType: block.mimeType, data: block.data });
    if (block.type === 'resource' && 'text' in block.resource) attachments.push({ resource: block.resource });
  }
  return { text: text.join(' '), ...(attachments.length ? { attachments } : {}) };
}
