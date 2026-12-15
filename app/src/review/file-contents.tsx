import { useEffect, useMemo, useRef, useState } from 'react';
import { ImageGallery } from '@/chat/image-gallery';
import { AttachmentDescription } from '@/components/ui/attachment';
import { DocumentView } from './document-view';
import { decode, mediaType, type Bytes } from './file-bytes';
import { fileSize } from './file-read';
import { SaveCopy, useObjectURL } from './save-copy';

function sourceText(bytes: Bytes) {
  if (bytes.includes(0) || bytes.length > 2 * 1024 * 1024) return;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (text.split(/\r\n?|\n/, 100_001).length <= 100_000) return text;
  } catch { /* Binary or unsupported encoding. */ }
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
            ? <ImageGallery pictures={[{ name, src, file }]} />
            : <MediaPlayer src={src} type={media} name={name} />)
            : <p className="text-sm">No preview available. Text previews support UTF-8 up to 2 MiB and 100,000 lines.</p>}
        </div>
      )}
      <div className="flex justify-end border-t px-2"><SaveCopy file={file} url={src} /></div>
    </>
  );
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
      <AttachmentDescription>{file.type} · {fileSize(file.size)}</AttachmentDescription>
      {src && (/^(audio|video)\//.test(file.type)
        ? <MediaPlayer key={src} src={src} type={file.type} name={label} />
        : file.type.startsWith('image/') && <ImageGallery pictures={[{ src, name: label, file }]} />)}
      <SaveCopy file={file} url={src} />
    </>
  );
}
