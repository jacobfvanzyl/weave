import type { ThreadActions } from '@/app/app-controller';
import { HOST_PROTOCOL, type PreviewFileResponse } from '@/host/protocol';

export type Preview = NonNullable<ThreadActions['previewFile']>;

export const fileSize = (bytes: number) => bytes < 1024 ? bytes + ' B'
  : bytes < 1024 * 1024 ? Math.ceil(bytes / 1024) + ' KiB' : (bytes / 1024 / 1024).toFixed(1) + ' MiB';

/** Only called after inspection, and for an outside file after an explicit choice.
 * One read in flight. Dropping the view cancels all remaining chunks. */
export async function readFile(
  preview: Preview,
  path: string,
  meta: PreviewFileResponse,
  signal: AbortSignal,
  progress: (bytes: number) => void,
) {
  if (!meta.ticket || !Number.isSafeInteger(meta.size) || meta.size < 0 || meta.size > HOST_PROTOCOL.files.maxPreviewBytes) {
    throw new Error('This Host cannot preview a file of this size.');
  }
  const bytes = new Uint8Array(meta.size);
  let offset = 0;
  let ticket: string | undefined | null = meta.ticket;
  while (ticket) {
    signal.throwIfAborted();
    const part = await preview(path, meta.outside ? { ticket, allowOutside: true } : { ticket });
    signal.throwIfAborted();
    if (part.revision !== meta.revision || part.size !== meta.size || part.path !== meta.path || part.outside !== meta.outside) {
      throw new Error('The file changed. Open it again to read the new version.');
    }
    const chunk = part.data == null ? undefined : atob(part.data);
    if (chunk?.length !== Math.min(bytes.length - offset, HOST_PROTOCOL.files.previewChunkBytes)
      || Boolean(part.ticket) !== (offset + chunk.length < bytes.length)) {
      throw new Error('The Host returned an incomplete file.');
    }
    for (let i = 0; i < chunk.length; i++) bytes[offset++] = chunk.charCodeAt(i);
    ticket = part.ticket;
    progress(offset);
  }
  return bytes;
}
