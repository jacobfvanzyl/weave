import { useState } from 'react';
import { ArrowExpand01Icon, ZoomInIcon, ZoomOutIcon } from '@hugeicons/core-free-icons';
import { HugeiconsIcon } from '@hugeicons/react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { Visual } from '@/chat/transcript-types';
import { VisualFrame } from './visual-frame';

/** A second view of the same verified bytes. The inline document keeps its
 * interactive state, anchor and opener while the larger copy is in front. */
export function VisualDialog({ visual, html }: { visual: Visual; html: string }) {
  const [open, setOpen] = useState(false);
  const [scale, setScale] = useState(100);
  const [failed, fail] = useState(false);
  const [warning, warn] = useState(false);
  return (
    <Dialog open={open} onOpenChange={next => {
      if (next) { setScale(100); fail(false); warn(false); }
      setOpen(next);
    }}>
      <DialogTrigger render={<Button size="icon-sm" variant="ghost" className="text-muted-foreground pointer-coarse:size-10" />}
        aria-label={'Expand ' + visual.title} title="Expand Visual">
        <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={2} className="size-4" />
      </DialogTrigger>
      <DialogContent className="flex h-[calc(var(--app-height,100dvh)-2rem)] w-[calc(100%-2rem)] max-w-none flex-col gap-0 overflow-hidden bg-background p-0 sm:max-w-none">
        <header className="flex min-h-12 shrink-0 flex-wrap items-center gap-x-3 gap-y-1 border-b py-1 ps-4 pe-11">
          <DialogTitle className="min-w-0 flex-1 truncate text-sm">{visual.title}</DialogTitle>
          <div className="flex items-center gap-1">
            <Button aria-label="Zoom out" title="Zoom out" variant="ghost" size="icon"
              className="pointer-coarse:size-10" disabled={scale <= 50} onClick={() => setScale(n => Math.max(50, n - 25))}>
              <HugeiconsIcon icon={ZoomOutIcon} strokeWidth={2} />
            </Button>
            <Button aria-label="Reset zoom" title="Reset zoom" variant="ghost" size="sm"
              className="w-14 tabular-nums pointer-coarse:h-10" onClick={() => setScale(100)}>{scale}%</Button>
            <Button aria-label="Zoom in" title="Zoom in" variant="ghost" size="icon"
              className="pointer-coarse:size-10" disabled={scale >= 200} onClick={() => setScale(n => Math.min(200, n + 25))}>
              <HugeiconsIcon icon={ZoomInIcon} strokeWidth={2} />
            </Button>
          </div>
        </header>
        <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-3 sm:p-6">
          {!failed && <VisualFrame visual={visual} html={html} zoom={scale / 100}
            onEscape={() => setOpen(false)} onWarning={() => warn(true)} onError={() => fail(true)} />}
          {(failed || warning) && <p className="mt-3 text-sm/relaxed whitespace-pre-wrap" dir="auto">{visual.text}</p>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
