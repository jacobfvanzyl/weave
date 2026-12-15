import { createContext, useContext, useMemo, useRef, useState } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { Add01Icon, ArrowLeft01Icon, ArrowRight01Icon, Image01Icon, Remove01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { decode } from '@/review/file-bytes';
import { SaveCopy, useObjectURL } from '@/review/save-copy';
import { ImageMarkup } from './image-markup';

export const PhotoDraft = createContext<((file: File) => void) | undefined>(undefined);
export type Picture = { name: string; src: string; file?: File; data?: string };

/** Decode only an open original. Saving a zoomed picture must retain the original bytes. */
function Original({ picture: { name, data, file } }: { picture: Picture }) {
  const original = useMemo(() => {
    if (file || !data) return file;
    const decoded = decode(data, name);
    if (!decoded?.type.startsWith('image/')) return;
    if (name !== 'Image') return decoded;
    const extension = decoded.type.slice('image/'.length);
    return new File([decoded], 'Image.' + extension, { type: decoded.type });
  }, [name, data, file]);
  const url = useObjectURL(original);
  return original && <SaveCopy file={original} url={url} />;
}

function Thumbnail({ picture, small, open }: { picture: Picture; small: boolean; open(target: HTMLElement): void }) {
  const [failed, setFailed] = useState(false);
  return (
    <button type="button" aria-label={'Show ' + picture.name} aria-haspopup="dialog" onClick={(event) => open(event.currentTarget)}
      className={cn('min-w-0 shrink-0 overflow-hidden rounded-lg border bg-muted outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
        small ? 'size-20' : 'flex max-w-full items-center justify-center')}>
      {failed
        ? <span className="flex flex-col items-center gap-1 p-2 text-xs text-muted-foreground">
            <HugeiconsIcon icon={Image01Icon} strokeWidth={1.75} className="size-4" />Unavailable
          </span>
        : <img alt={picture.name} src={picture.src} loading="lazy" decoding="async" onError={() => setFailed(true)}
            className={small ? 'size-full object-cover' : 'max-h-80 max-w-full object-contain'} />}
    </button>
  );
}

/** One run of pictures in a message. Never cross a passage, a tool or a message boundary. */
export function ImageGallery({ pictures, small = false }: { pictures: Picture[]; small?: boolean }) {
  const attach = useContext(PhotoDraft);
  const [loaded, setLoaded] = useState<HTMLImageElement>();
  const [editing, setEditing] = useState(false);
  const [index, setIndex] = useState<number>();
  const [zoom, setZoom] = useState(1);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  const origin = useRef<HTMLElement | null>(null);
  const swipe = useRef<{ x: number; y: number } | null>(null);
  const picture = index != null ? pictures[index] : undefined;
  const select = (next?: number) => {
    setLoaded(undefined); setEditing(false);
    setZoom(1); setError(false); setRetry(0); setIndex(next);
  };
  const step = (offset: number) => {
    if (index != null && pictures.length > 1) select((index + offset + pictures.length) % pictures.length);
  };
  const scale = (delta: number) => setZoom((value) => Math.max(0.5, Math.min(4, value + delta)));
  return (
    <div className={cn('min-w-0 items-start gap-2',
      small || pictures.length === 1 ? 'flex flex-wrap'
        : pictures.length === 2 ? 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))]'
        : 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,10rem),1fr))]',
    )} data-slot="image-thumbnails">
      {pictures.map((item, i) => (
        <Thumbnail key={i} picture={item} small={small}
          open={(target) => { origin.current = target; select(i); }} />
      ))}
      <Dialog open={!!picture} onOpenChange={(value) => { if (!value) select(); }}>
        <DialogContent finalFocus={() => origin.current ?? false}
          className="flex h-[min(50rem,calc(var(--app-height,100dvh)-2rem))] w-[min(62rem,calc(100%-1rem))] max-w-none flex-col gap-2 p-2 sm:max-w-none"
          onKeyDown={(event) => {
            if (editing || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
            switch (event.key) {
              case 'ArrowLeft': step(-1); break;
              case 'ArrowRight': step(1); break;
              case '+': case '=': scale(0.25); break;
              case '-': scale(-0.25); break;
              case '0': setZoom(1); break;
              default: return;
            }
            event.stopPropagation();
            event.preventDefault();
          }}>
          {picture && index != null && <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-1 pr-9">
              <DialogTitle className="min-w-0 flex-1 truncate px-2 py-1 text-sm" dir="auto" title={picture.name}>{picture.name}</DialogTitle>
              {!editing && <Original key={index} picture={picture} />}
            </div>
            {editing && loaded && attach
              ? <ImageMarkup name={picture.name} image={loaded} cancel={() => setEditing(false)}
                  add={(file) => { origin.current = null; select(); attach(file); }} />
              : <>
            <div key={index} className="min-h-0 flex-1 overflow-auto overscroll-contain rounded-md bg-muted"
              onTouchStart={(event) => {
                const touch = event.touches[0];
                swipe.current = zoom === 1 && event.touches.length === 1 ? { x: touch.clientX, y: touch.clientY } : null;
              }}
              onTouchCancel={() => { swipe.current = null; }}
              onTouchEnd={(event) => {
                const start = swipe.current;
                swipe.current = null;
                const end = event.changedTouches[0];
                if (!start || !end || event.touches.length) return;
                const dx = end.clientX - start.x;
                if (Math.abs(dx) > Math.max(40, Math.abs(end.clientY - start.y) * 2)) step(dx > 0 ? -1 : 1);
              }}>
              {error ? <div className="flex h-full flex-col items-center justify-center gap-2 px-4">
                <span role="alert" className="wrap-anywhere">Couldn’t display {picture.name}.</span>
                <Button variant="outline" onClick={() => { setRetry(retry + 1); setError(false); }}>Retry</Button>
              </div> : (
                <img key={retry} alt={picture.name} src={picture.src} onError={() => { setLoaded(undefined); setError(true); }}
                  onLoad={(event) => setLoaded(event.currentTarget)}
                  className="mx-auto block max-w-none object-contain" style={{ width: zoom * 100 + '%', height: zoom * 100 + '%' }} />
              )}
            </div>
            <div className="flex flex-wrap items-center justify-center gap-1 pb-0.5">
              {pictures.length > 1 && <>
                <Button size="icon" variant="ghost" aria-label="Previous image" onClick={() => step(-1)}>
                  <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
                </Button>
                <span aria-live="polite" className="tabular-nums">{index + 1} of {pictures.length}</span>
                <Button size="icon" variant="ghost" aria-label="Next image" onClick={() => step(1)}>
                  <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} />
                </Button>
                <span className="mx-1 h-4 border-l" aria-hidden />
              </>}
              <Button size="icon" variant="ghost" aria-label="Zoom out" disabled={error || zoom <= 0.5} onClick={() => scale(-0.25)}>
                <HugeiconsIcon icon={Remove01Icon} strokeWidth={2} />
              </Button>
              <Button size="sm" variant="ghost" className="w-14 tabular-nums" aria-label="Reset zoom" onClick={() => setZoom(1)}>{zoom * 100}%</Button>
              <Button size="icon" variant="ghost" aria-label="Zoom in" disabled={error || zoom >= 4} onClick={() => scale(0.25)}>
                <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
              </Button>
              {attach && !error && <Button size="sm" variant="outline" disabled={!loaded} onClick={() => setEditing(true)}>Mark up</Button>}
            </div>
            </>}
          </>}
        </DialogContent>
      </Dialog>
    </div>
  );
}
