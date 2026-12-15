import { HOST_PROTOCOL } from '@/host/protocol';

export type Bytes = Uint8Array<ArrayBuffer>;

/** Never use a suffix to turn arbitrary bytes into an active document. */
export function mediaType(bytes: Bytes, name: string) {
  const prefix = String.fromCharCode(...bytes.subarray(0, 16));
  if (prefix.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (prefix.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (/^GIF8[79]a/.test(prefix)) return 'image/gif';
  if (prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WEBP') return 'image/webp';
  if (prefix.startsWith('RIFF') && prefix.slice(8, 12) === 'WAVE') return 'audio/wav';
  if (prefix.startsWith('ID3') || (bytes[0] === 255 && (bytes[1] & 224) === 224)) return 'audio/mpeg';
  if (prefix.startsWith('OggS')) return /\.ogv$/i.test(name) ? 'video/ogg' : 'audio/ogg';
  if (prefix.startsWith('fLaC')) return 'audio/flac';
  if (prefix.slice(4, 8) === 'ftyp') {
    if (['avif', 'avis'].includes(prefix.slice(8, 12))) return 'image/avif';
    return /\.(m4a|m4b)$/i.test(name) ? 'audio/mp4' : 'video/mp4';
  }
  if (prefix.startsWith('\x1aE\xdf\xa3')) return /\.weba$/i.test(name) ? 'audio/webm' : 'video/webm';
}

export function decode(data: string, name: string, audio?: string) {
  const limit = HOST_PROTOCOL.files.maxPreviewBytes;
  if (data.length > 4 * Math.ceil(limit / 3)) return;
  try {
    const raw = atob(data);
    if (raw.length > limit) return;
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const type = audio && /^audio\/[a-z0-9.+-]+$/i.test(audio) ? audio : mediaType(bytes, name);
    return new File([bytes], name, { type: type ?? 'application/octet-stream' });
  } catch { return; }
}
