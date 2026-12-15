import { useLayoutEffect, useRef, useState, type PointerEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { scaledSize } from './prompt-images';

type Point = { x: number; y: number };
type Mark = { color: string; start: Point; end: Point; label: string };
const palette = { Red: '#e34044', Blue: '#0077e6', Yellow: '#ffcf35', White: '#ffffff' };
const clamp = (value: number) => Math.min(1, Math.max(0, value));
const position = (event: PointerEvent<HTMLCanvasElement>) => {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) };
};

function paint(context: CanvasRenderingContext2D, image: HTMLImageElement, marks: Mark[]) {
  const { width, height } = context.canvas;
  const unit = Math.max(width, height) / 600;
  context.clearRect(0, 0, width, height);
  context.drawImage(image, 0, 0, width, height);
  context.lineCap = 'round';
  context.lineJoin = 'round';
  for (const { start, end, color, label } of marks) {
    context.lineWidth = 3 * unit;
    if (label) {
      context.font = 'bold ' + 16 * unit + 'px sans-serif';
      context.fillStyle = color;
      context.strokeStyle = '#161619';
      context.textBaseline = 'middle';
      context.textAlign = end.x > 0.6 ? 'right' : 'left';
      context.strokeText(label, end.x * width, end.y * height);
      context.fillText(label, end.x * width, end.y * height);
    } else {
      context.strokeStyle = color;
      context.beginPath();
      context.moveTo(start.x * width, start.y * height);
      context.lineTo(end.x * width, end.y * height);
      context.stroke();
    }
  }
}

/** Work on a bounded copy. The source and the transcript are never modified. */
export function ImageMarkup({ name, image, cancel, add }: {
  name: string; image: HTMLImageElement; cancel(): void; add(file: File): void;
}) {
  const surface = useRef<HTMLCanvasElement>(null);
  const [marks, setMarks] = useState<Mark[]>([]);
  const [color, setColor] = useState<string>(palette.Red);
  const [label, setLabel] = useState('');
  const [cursor, setCursor] = useState<Point>({ x: 0.5, y: 0.5 });
  const [start, setStart] = useState<Point>();
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState('');
  const size = scaledSize(image.naturalWidth, image.naturalHeight);
  useLayoutEffect(() => {
    const context = surface.current?.getContext('2d');
    if (!context) { setFailure('Couldn’t prepare this image.'); return; }
    paint(context, image, start ? [...marks, { color, label, start, end: cursor }] : marks);
  }, [image, marks, color, label, cursor, start]);
  const place = (end: Point) => {
    setMarks([...marks, { start: start ?? end, end, label, color }]);
    setStart(undefined);
    setLabel('');
  };
  const finish = () => {
    const canvas = surface.current;
    if (!canvas || start || !marks.length) return;
    setSaving(true);
    const complete = (blob: Blob | null) => {
      if (surface.current !== canvas) return;
      setSaving(false);
      if (!blob) { setFailure('Couldn’t create the copy. Try again.'); return; }
      add(new File([blob], (name.replace(/\.[^./]+$/, '') || 'Image') + '-marked.png', { type: 'image/png' }));
    };
    try { canvas.toBlob(complete, 'image/png'); }
    catch { complete(null); }
  };
  return (
    <>
      <div className="flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-md bg-muted">
        <div className="relative flex max-h-full max-w-full items-center justify-center">
          <canvas ref={surface} {...size} tabIndex={0} aria-label="Image markup"
            className="block max-h-[min(60dvh,calc(var(--app-height,100dvh)-14rem))] max-w-full cursor-crosshair touch-none focus-visible:ring-2 focus-visible:ring-ring"
            onPointerDown={(event) => {
              if (saving || !event.isPrimary || event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              const point = position(event);
              setStart(point); setCursor(point);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) setCursor(position(event));
            }}
            onPointerCancel={() => setStart(undefined)}
            onPointerUp={(event) => {
              if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
              event.currentTarget.releasePointerCapture(event.pointerId);
              place(position(event));
            }}
            onKeyDown={(event) => {
              if (saving) return;
              const by = event.shiftKey ? 0.1 : 0.02;
              switch (event.key) {
                case 'ArrowLeft': setCursor({ ...cursor, x: clamp(cursor.x - by) }); break;
                case 'ArrowRight': setCursor({ ...cursor, x: clamp(cursor.x + by) }); break;
                case 'ArrowUp': setCursor({ ...cursor, y: clamp(cursor.y - by) }); break;
                case 'ArrowDown': setCursor({ ...cursor, y: clamp(cursor.y + by) }); break;
                case 'Enter': case ' ': if (label || start) place(cursor); else setStart(cursor); break;
                case 'Escape': if (!start) return; setStart(undefined); break;
                default: return;
              }
              event.preventDefault(); event.stopPropagation();
            }} />
          <span className="pointer-events-none absolute hidden size-2 -translate-x-1/2 -translate-y-1/2 rounded-full border border-white ring-1 ring-black [canvas:focus-visible+&]:block"
            style={{ left: cursor.x * 100 + '%', top: cursor.y * 100 + '%', backgroundColor: color }} />
        </div>
      </div>
      {failure && <p role="alert" className="text-center">{failure}</p>}
      <p className="text-center text-xs text-muted-foreground">{label ? 'Tap to place the label.' : 'Drag to draw a line.'} Or use the arrow keys and Enter.</p>
      <div className="flex flex-wrap items-center justify-center gap-1">
        {Object.entries(palette).map(([name, shade]) => <Button key={name} size="icon" variant="ghost" aria-label={name}
          aria-pressed={color === shade} className="pointer-coarse:size-9" onClick={() => setColor(shade)}>
          <span className="size-4 rounded-full border border-foreground/15" style={{ backgroundColor: shade }} />
        </Button>)}
        <Input placeholder="Label" aria-label="Label" maxLength={100} value={label}
          className="min-w-24 max-w-52 flex-1" onChange={(event) => { setStart(undefined); setLabel(event.target.value); }} />
        <Button variant="ghost" disabled={saving || (!start && !marks.length)} onClick={() => {
          if (start) setStart(undefined); else setMarks(marks.slice(0, -1));
        }}>Undo</Button>
        <Button variant="ghost" onClick={cancel}>Cancel</Button>
        <Button busy={saving} disabled={!!start || !marks.length || !!label} onClick={finish}>Add to draft</Button>
      </div>
    </>
  );
}
