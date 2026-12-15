import type { TextResourceContents } from '@/chat/transcript-types';

// The TUI's per-file limit (tui/src/attachments.rs), with a separate total for a multi-file pick.
export const MAX_TEXT_FILE_BYTES = 256 * 1024;
export const MAX_PROMPT_TEXT_BYTES = 1024 * 1024;
export const MAX_PROMPT_ATTACHMENTS = 10;

/** An identifier for inline content. Never advertise a path on the client as a file on the Host. */
export const ATTACHMENT_URI = 'attachment:///';
const unsafeName = /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu;
export function attachmentName(name: string) {
  const leaf = name.split(/[\\/]/).at(-1)?.replace(unsafeName, '�');
  return leaf && leaf !== '.' && leaf !== '..' ? leaf : 'File';
}

export function documentName(uri: string) {
  const name = uri.split('/').at(-1) ?? '';
  try {
    return attachmentName(decodeURIComponent(name));
  } catch {
    return attachmentName(name);
  }
}

export function documentUri(name: string) {
  return ATTACHMENT_URI + encodeURIComponent(attachmentName(name));
}

/** Keep the extension visible when different files share a name. */
export function distinctName(name: string, taken: Set<string>) {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const suffix = dot > 0 ? name.slice(dot) : '';
  let result = name;
  for (let index = 2; taken.has(result); index++) result = `${stem} (${index})${suffix}`;
  return result;
}

/** Only bytes from an explicit file pick or drop ever reach this function.
 * File.text() silently replaces malformed sequences. Reject them instead. */
export async function promptTextFile(file: File): Promise<TextResourceContents> {
  const name = attachmentName(file.name);
  if (!file.size) throw new Error(`“${name}” is empty. Choose a nonempty text file.`);
  if (file.size > MAX_TEXT_FILE_BYTES) throw new Error(`“${name}” is too large. Choose a text file up to 256 KiB.`);
  const type = file.type.toLowerCase();
  if (/^application\/(?:pdf|zip|msword|vnd\.openxmlformats-officedocument\.)/.test(type)) {
    throw new Error(`“${name}” isn't plain text. Choose a UTF-8 text or code file.`);
  }
  const bytes = await file.arrayBuffer().catch(() => { throw new Error(`Couldn't read “${name}”. Choose the file again.`); });
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`Couldn't read “${name}” as UTF-8 text. Choose a plain text or code file.`);
  }
  // Some platforms report code (notably .ts) as video. Inspect the actual
  // content instead of assuming that a file's browser-reported type is accurate.
  if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text) || text.startsWith('%PDF-')) {
    throw new Error(`“${name}” isn't plain text. Choose a UTF-8 text or code file.`);
  }
  const mimeType = /^(?:text\/[\w.+-]+|application\/(?:json|xml|javascript|yaml))$/.test(type) ? type : 'text/plain';
  return { uri: documentUri(name), mimeType, text };
}
