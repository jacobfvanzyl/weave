import { HOST_PROTOCOL } from '@/host/protocol';
import { platform } from '@/app/platform';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ImageGallery } from '@/chat/image-gallery';
import { Button, buttonVariants } from '@/components/ui/button';
import { DocumentView } from './document-view';

type Bytes = Uint8Array<ArrayBuffer>;

/** Never use a suffix to turn arbitrary bytes into an active document. */
function mediaType(bytes: Bytes, name: string) {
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

function sourceText(bytes: Bytes) {
  if (bytes.includes(0) || bytes.length > 2 * 1024 * 1024) return;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.split(/\r\n?|\n/, 100_001).length <= 100_000) return text;
  } catch { /* Binary or unsupported encoding. */ }
}

function useObjectURL(file: File) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    const src = URL.createObjectURL(file);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [file]);
  return url;
}

export function SaveCopy({ file, url }: { file: File; url?: string }) {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const save = platform().saveCopy;
  const canShare = !!navigator.share && navigator.canShare?.({ files: [file] });
  return (
    <div className="flex flex-wrap items-center justify-end gap-1">
      {error && <span role="alert">{error}</span>}
      {canShare && <Button variant="ghost" size="sm" onClick={() => {
        setError('');
        void navigator.share({ files: [file] }).catch((error) => { if (error.name !== 'AbortError') setError('Couldn’t share this file.'); });
      }}>Share</Button>}
      {save ? (
        <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={async () => {
          setSaving(true);
          setError('');
          try { await save(file); }
          catch { setError('Couldn’t save this copy.'); }
          finally { setSaving(false); }
        }}>Save copy</Button>
      ) : url && <a className={buttonVariants({ variant: 'ghost', size: 'sm' })} href={url} download={file.name}>Save copy</a>}
    </div>
  );
}

export function MediaPlayer({ src, type, name }: { src: string; type: string; name: string }) {
  const [error, setError] = useState(false);
  const ref = useRef<HTMLMediaElement | null>(null);
  useEffect(() => {
    const player = ref.current;
    if (!player) return;
    const visibility = () => { if (document.hidden) player.pause(); };
    const observer = typeof IntersectionObserver === 'undefined' ? undefined :
      new IntersectionObserver(([entry]) => { if (!entry.isIntersecting) player.pause(); });
    observer?.observe(player);
    document.addEventListener('visibilitychange', visibility);
    return () => {
      observer?.disconnect();
      document.removeEventListener('visibilitychange', visibility);
      if (!player.paused) player.pause();
    };
  }, [src, error]);
  const Player = type.startsWith('video/') ? 'video' : 'audio';
  if (error) return <p role="alert" className="p-2 text-xs wrap-anywhere">Couldn’t play {name} on this device.</p>;
  return <Player ref={(node) => { ref.current = node; }} controls playsInline aria-label={name} src={src} preload="metadata" onError={() => setError(true)}
    className="max-h-[55dvh] w-full max-w-full rounded-md" />;
}

export function FileContents({ bytes, name, location }: { bytes: Bytes; name: string; location?: string }) {
  const media = useMemo(() => mediaType(bytes, name), [bytes, name]);
  const file = useMemo(() => new File([bytes], name, { type: media ?? 'application/octet-stream' }), [bytes, name, media]);
  const text = useMemo(() => !media ? sourceText(bytes) : undefined, [media, bytes]);
  const src = useObjectURL(file);
  return (
    <>
      {text != null ? <DocumentView name={name} text={text} location={location} /> : (
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-3">
          {media ? src && (media.startsWith('image/')
            ? <ImageGallery pictures={[{ name, src }]} />
            : <MediaPlayer src={src} type={media} name={name} />)
            : <p className="text-sm">No preview available. Text previews support UTF-8 up to 2 MiB and 100,000 lines.</p>}
        </div>
      )}
      <div className="flex justify-end border-t px-2"><SaveCopy file={file} url={src} /></div>
    </>
  );
}

function decode(data: string, name: string, audio?: string) {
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

/** The URI labels the embedded bytes. Never dereference it or trust its MIME type. */
export function EmbeddedFile({ name, data, audio }: { name: string; data: string; audio?: string }) {
  const file = useMemo(() => decode(data, name, audio), [data, name, audio]);
  if (!file) return <span className="text-xs text-muted-foreground">Invalid attachment or file larger than 16 MiB.</span>;
  return <EmbeddedPreview file={file} label={audio ? 'Audio content' : name} />;
}

function EmbeddedPreview({ file, label }: { file: File; label: string }) {
  const src = useObjectURL(file);
  return (
    <>
      {src && (/^(audio|video)\//.test(file.type)
        ? <MediaPlayer key={src} src={src} type={file.type} name={label} />
        : file.type.startsWith('image/') && <ImageGallery pictures={[{ src, name: label }]} />)}
      <SaveCopy file={file} url={src} />
    </>
  );
}
