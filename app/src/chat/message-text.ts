import type { TranscriptMessage } from './acp-transcript';

/**
 * The person's or agent's Markdown, as it arrived. Adjacent text blocks can be pieces of a
 * single word. Never turn a thought, an attachment or its data into text to copy or send.
 */
export function messageText(message: TranscriptMessage): string {
  const parts: string[] = [];
  for (const chunk of message.chunks) {
    if (chunk.kind !== 'message') continue;
    let text = '';
    for (const block of chunk.content) {
      if (block.type === 'text') text += block.text;
      else if (text) {
        parts.push(text);
        text = '';
      }
    }
    if (text) parts.push(text);
  }
  return parts.join('\n\n');
}

/** Keep blank lines in the quotation. Leave a fresh paragraph ready for a reply. */
export function quoteMessage(text: string): string {
  return text.split(/\r\n?|\n/).map((line) => line ? `> ${line}` : '>').join('\n') + '\n\n';
}
