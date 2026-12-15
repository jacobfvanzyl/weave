import { useEffect, useRef, useState, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowExpand01Icon, ArrowShrink01Icon, SourceCodeIcon, Svg01Icon } from '@hugeicons/core-free-icons';
import { Button } from '@/components/ui/button';
import { Dialog, DialogClose, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { cn } from '@/lib/utils';
import { CopyIcon, useCopy } from './copy';
import { replyPanel } from './reply-panel';
import { inertSvg } from './mermaid';

/** Export the inert drawing on screen. Streamdown mounts it asynchronously and owns pan and
 * zoom. Leave it mounted while reading the source so the viewport and location are preserved. */
export function Diagram({ raw, children, arriving }: { raw: string; children: ReactNode; arriving: boolean }) {
  const drawing = useRef<HTMLDivElement>(null);
  const [svg, setSvg] = useState<SVGSVGElement | null>(null);
  const [source, setSource] = useState(false);
  const { copy, result } = useCopy();
  const code = raw.replace(/\n$/, '');

  useEffect(() => {
    const container = drawing.current;
    if (!container) return;
    const read = () => setSvg(container.querySelector<SVGSVGElement>('[role="img"] svg'));
    read();
    const observer = new MutationObserver(read);
    observer.observe(container, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [arriving]);

  return (
    <div data-slot="diagram" dir="ltr" className="relative min-w-0 rounded-lg border border-border/80 bg-input-background">
      <div data-reply-action="" className="flex min-h-9 items-center gap-1 px-2 py-1 text-xs text-muted-foreground select-none">
        {!result && <span className="ms-1 truncate font-mono">mermaid</span>}
        <span aria-live="polite" className={cn('ms-1 me-auto truncate', result && !result.ok && 'text-destructive')}>
          {result?.label}
        </span>
        {svg && <>
          <Button type="button" variant="ghost" size="icon" aria-label="Diagram source" title="Diagram source"
            aria-pressed={source} onClick={() => setSource(!source)}
            className="aria-pressed:bg-accent aria-pressed:text-foreground pointer-coarse:size-10">
            <HugeiconsIcon icon={SourceCodeIcon} strokeWidth={1.75} />
          </Button>
          <Button type="button" variant="ghost" size="icon" aria-label="Copy diagram as SVG" title="Copy diagram as SVG"
            className="pointer-coarse:size-10"
            onClick={() => void copy(inertSvg(new XMLSerializer().serializeToString(svg)), 'Copied SVG')}>
            <HugeiconsIcon icon={Svg01Icon} strokeWidth={1.75} />
          </Button>
        </>}
        <Button type="button" variant="ghost" size="icon" aria-label="Copy diagram source" title="Copy diagram source"
          className="pointer-coarse:size-10" onClick={() => void copy(code, 'Copied source')}>
          <CopyIcon result={result?.label === 'Copied SVG' ? undefined : result} />
        </Button>
        {svg && (
          <Dialog>
            <DialogTrigger aria-label="View fullscreen" title="View fullscreen"
              render={<Button variant="ghost" size="icon" className="pointer-coarse:size-10" />}>
              <HugeiconsIcon icon={ArrowExpand01Icon} strokeWidth={1.75} />
            </DialogTrigger>
            <DialogContent showCloseButton={false} data-diagram-viewer="" className="h-full max-w-none grid-cols-1 grid-rows-1 gap-0 rounded-none sm:max-w-none">
              <DialogTitle className="sr-only">View fullscreen</DialogTitle>
              <DialogClose aria-label="Exit fullscreen" title="Exit fullscreen"
                render={<Button variant="ghost" size="icon" className="absolute top-3 right-3 z-10 pointer-coarse:size-10" />}>
                <HugeiconsIcon icon={ArrowShrink01Icon} strokeWidth={1.75} />
              </DialogClose>
              {children}
            </DialogContent>
          </Dialog>
        )}
      </div>
      <pre aria-label="Mermaid source" data-reply-panel="" hidden={!source && !arriving}
        ref={replyPanel(() => setSource(true))}
        className="max-h-96 overflow-auto px-3 pb-3 font-mono text-xs/relaxed whitespace-pre-wrap wrap-anywhere">
        {(source || arriving) && code}
      </pre>
      {!arriving && <div ref={drawing} hidden={source}>{children}</div>}
    </div>
  );
}
