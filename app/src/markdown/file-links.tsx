import { createContext, useContext, useLayoutEffect, useState, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { defaultComponents, type ExtraProps } from 'streamdown';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useCopy } from './copy';
import { OpenFile } from '@/review/file-target';
import { labelsFor, reference, type FileReference } from './file-reference';
import { scrollToFragment } from './fragments';

export const FileLabels = createContext<ReadonlyMap<string, string>>(new Map());

// Streamdown parses separately memoized blocks. Index only their rendered destinations,
// once per change to the reply, so a late link can disambiguate one in an earlier block.
export function useFileLabels(root: RefObject<HTMLElement | null>, markdown?: string) {
  const [labels, setLabels] = useState(() => new Map<string, string>());
  useLayoutEffect(() => {
    const view = root.current;
    if (!view || (!labels.size && !markdown?.includes(']'))) return;
    const paths = new Set<string>();
    for (const file of view.querySelectorAll<HTMLElement>('[data-file-path]')) {
      if (file.closest('[data-slot="message-response"]') === view) paths.add(file.dataset.filePath!);
    }
    const next = labelsFor(paths);
    if (labels.size !== next.size || [...next].some(([path, name]) => labels.get(path) !== name)) setLabels(next);
  }, [root, markdown, labels]);
  return labels;
}

function InspectFile({ file }: { file: FileReference }) {
  const { copy, result } = useCopy();
  return (
    <>
      <DialogTitle>File reference</DialogTitle>
      <DialogDescription dir="ltr" className="max-h-[40dvh] overflow-auto rounded-md bg-muted p-2 font-mono text-foreground wrap-anywhere select-text">
        {file.destination}
      </DialogDescription>
      <DialogFooter className="items-stretch sm:items-center">
        <span aria-live="polite" className="me-auto text-muted-foreground">{result?.label}</span>
        {file.path !== file.destination && (
          <Button variant="outline" className="pointer-coarse:h-10" onClick={() => void copy(file.path, 'Copied path')}>Copy path</Button>
        )}
        <Button className="pointer-coarse:h-10" onClick={() => void copy(file.destination, 'Copied destination')}>Copy destination</Button>
      </DialogFooter>
    </>
  );
}

type LinkProps = ComponentProps<'a'> & ExtraProps & { 'data-file-destination'?: string };

export function ReplyLink({ node, href, 'data-file-destination': destination, ...props }: LinkProps) {
  if (!destination && href?.startsWith('#')) {
    return <a href={href} data-fragment={href.slice(1)} onClick={scrollToFragment} {...props} />;
  }
  const file = destination && reference(destination);
  if (!file) {
    const link = <defaultComponents.a node={node} href={href} {...props} />;
    return href ? <span data-destination={href}>{link}</span> : link;
  }
  return <FileLink file={file}>{props.children}</FileLink>;
}

export function FileLink({ file, children: label }: { file: FileReference; children: ReactNode }) {
  const labels = useContext(FileLabels);
  const open = useContext(OpenFile);
  const path = (labels.get(file.path) ?? file.name.normalize()) + file.location;
  const content = label === file.name || label === file.path || label === file.destination ? path : label;
  const trigger = {
    title: file.destination, 'data-file-path': file.path, 'data-destination': file.destination, dir: 'ltr',
    className: 'inline max-w-full cursor-pointer rounded bg-primary/10 px-1 text-start font-mono text-primary wrap-anywhere hover:bg-primary/20 focus-visible:ring-2',
  };
  if (open && !/^[a-z]:[\\/]/i.test(file.path)) {
    return <button type="button" aria-haspopup="dialog" {...trigger} onClick={(event) => open(file, event.currentTarget)}>{content}</button>;
  }
  return (
    <Dialog>
      <DialogTrigger {...trigger}>
        {content}
      </DialogTrigger>
      <DialogContent className="grid-cols-1 motion-reduce:animate-none sm:max-w-md">
        <InspectFile file={file} />
      </DialogContent>
    </Dialog>
  );
}
