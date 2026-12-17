import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { PhotoDraft } from '@/chat/image-gallery';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { Spinner } from '@/components/ui/spinner';
import { HOST_PROTOCOL, type PreviewFileResponse } from '@/host/protocol';
import { useCopy } from '@/markdown/copy';
import type { FileReference } from '@/markdown/file-reference';
import { fileSize, readFile, type Preview } from './file-read';
import { FileContents } from './file-contents';
import { OpenFile } from './file-target';
import type { ReviewCitation } from '@/chat/citation';
import { FileAnnotation } from './annotation';

type Target = FileReference & { revision?: string };

type State =
  | { kind: 'loading'; meta?: PreviewFileResponse; bytes: number }
  | { kind: 'outside' | 'limit'; meta: PreviewFileResponse }
  | { kind: 'loaded'; meta: PreviewFileResponse; bytes: Uint8Array<ArrayBuffer> }
  | { kind: 'error'; message: string };

function FilePanel({ host, file, online, preview, add }: {
  host: string; file: Target; online: boolean; preview?: Preview; add?(citation: ReviewCitation): void;
}) {
  const { copy, result } = useCopy();
  const [state, setState] = useState<State>({ kind: 'loading', bytes: 0 });
  const [attempt, setAttempt] = useState<{ approved?: PreviewFileResponse }>({});
  const request = useRef<AbortController | null>(null);
  const lostConnection = useRef(!online);
  useEffect(() => {
    if (!online || !preview) {
      lostConnection.current = true;
      setState({ kind: 'error', message: 'Open the file again to get the current version.' });
      return;
    }
    if (lostConnection.current) return;
    const abort = new AbortController();
    const { signal } = abort;
    request.current = abort;
    const open = async () => {
      setState({ kind: 'loading', bytes: 0 });
      const meta = attempt.approved ?? await preview(file.path);
      if (signal.aborted) return;
      if (file.revision && file.revision !== meta.revision) {
        return setState({ kind: 'error', message: 'This file changed. Your quote still refers to the previous revision.' });
      }
      if (!meta.ticket || meta.size > HOST_PROTOCOL.files.maxPreviewBytes) return setState({ kind: 'limit', meta });
      if (meta.outside && !attempt.approved) return setState({ kind: 'outside', meta });
      setState({ kind: 'loading', meta, bytes: 0 });
      const bytes = await readFile(preview, file.path, meta, signal, (bytes) => setState({ kind: 'loading', bytes, meta }));
      if (!signal.aborted) setState({ kind: 'loaded', meta, bytes });
    };
    void open().catch((error) => {
      if (!signal.aborted) setState({ kind: 'error', message: error instanceof Error ? error.message : 'Could not read this file.' });
    });
    return () => abort.abort();
  }, [attempt, file.path, file.revision, online, preview]);

  // Revalidate the identity only. A replacement always requires a fresh open,
  // including a fresh choice when its resolved path is outside the workspace.
  useEffect(() => {
    if (!online || !preview || state.kind !== 'loaded') return;
    let disposed = false;
    let pending = false;
    const check = async () => {
      if (pending || document.hidden) return;
      pending = true;
      try {
        const current = await preview(file.path);
        if (!disposed && (current.revision !== state.meta.revision || current.path !== state.meta.path || current.outside !== state.meta.outside)) {
          setState({ kind: 'error', message: 'The file changed. Open it again to read the new version.' });
        }
      } catch (error) {
        if (!disposed) setState({ kind: 'error', message: error instanceof Error ? error.message : 'Could not check this file.' });
      } finally {
        pending = false;
      }
    };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      disposed = true;
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [state, preview, online, file.path]);

  const meta = state.kind !== 'error' ? state.meta : undefined;
  const retry = () => { lostConnection.current = false; setAttempt({}); };
  return (
    <>
      <header className="min-w-0 border-b px-4 py-3 pr-12">
        <DialogTitle className="truncate text-sm" title={file.name}>{file.name}</DialogTitle>
        <DialogDescription className="mt-1 flex min-w-0 items-center gap-2 text-xs">
          <span className="shrink-0">{host}</span>
          <span className="min-w-0 truncate font-mono select-text" dir="ltr" title={file.destination}>{file.destination}</span>
          {meta && <span className="shrink-0">{fileSize(meta.size)}</span>}
        </DialogDescription>
      </header>
      {!online || !preview || state.kind !== 'loaded' ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-auto px-4 text-center text-sm">
          {!online ? <p role="status">{host} is offline. Reconnect to open this file.</p>
            : !preview ? <p>Update {host} to read files in this Thread.</p>
              : state.kind === 'error' ? <><p role="alert" className="wrap-anywhere">{state.message}</p><Button variant="outline" onClick={retry}>Retry</Button></>
                : state.kind === 'outside' ? <>
                  <p>This file is outside the workspace on {host}.</p>
                  <code dir="ltr" className="max-h-36 max-w-full overflow-auto rounded-md bg-muted p-2 text-xs wrap-anywhere select-text">{state.meta.path}</code>
                  <Button onClick={() => setAttempt({ approved: state.meta })}>Open this file once</Button>
                </> : state.kind === 'limit' ? <p>This file exceeds the {fileSize(HOST_PROTOCOL.files.maxPreviewBytes)} preview limit.</p>
                  : state.kind === 'loading' && <>
                    <Spinner aria-hidden="true" />
                    <p role="status">{meta ? 'Reading ' + fileSize(state.bytes) + ' of ' + fileSize(meta.size) : 'Checking file on ' + host + '…'}</p>
                    <Button variant="outline" onClick={() => {
                      request.current?.abort(); setState({ kind: 'error', message: 'Transfer cancelled.' });
                    }}>Cancel</Button>
                  </>}
        </div>
      ) : <FileAnnotation.Provider value={add && { add, origin: {
        kind: 'file', path: file.path, canonical: state.meta.path, revision: state.meta.revision,
      } }}>
        <FileContents name={state.meta.path.split('/').at(-1) || file.name} bytes={state.bytes} location={file.location} />
      </FileAnnotation.Provider>}
      <footer className="flex flex-wrap items-center justify-end gap-1 border-t px-2 py-2">
        <span className="mr-auto pl-1 text-muted-foreground" aria-live="polite">{result?.label ?? 'Read only'}</span>
        {online && preview && state.kind === 'loaded' && <Button size="sm" variant="ghost" onClick={retry}>Reload</Button>}
        {file.path !== file.destination && <Button size="sm" variant="ghost" onClick={() => void copy(file.path, 'Copied path')}>Copy path</Button>}
        <Button size="sm" variant="outline" onClick={() => void copy(file.destination, 'Copied destination')}>Copy destination</Button>
      </footer>
    </>
  );
}

type FileAccess = {
  host: string; scope?: string; online: boolean; preview?: Preview; onQuote?(citation: ReviewCitation): void;
};
const ThreadFiles = createContext<FileAccess | undefined>(undefined);

export function FileViewer({ children, ...access }: FileAccess & { children: ReactNode }) {
  return <ThreadFiles.Provider value={access}><FileLayer>{children}</FileLayer></ThreadFiles.Provider>;
}

/** Keep file dialogs inside the surrounding modal so Escape and focus return to the right place. */
export function FileLayer({ children }: { children: ReactNode }) {
  const access = useContext(ThreadFiles);
  const attach = useContext(PhotoDraft);
  const scope = access?.scope;
  const [target, setFile] = useState<Target & { scope?: string }>();
  const file = target?.scope === scope ? target : undefined;
  useEffect(() => { if (target && target.scope !== scope) setFile(undefined); }, [scope, target]);
  const opener = useRef<HTMLElement | null>(null);
  const open = useCallback((file: FileReference, trigger?: HTMLElement, revision?: string) => {
    opener.current = trigger ?? null;
    setFile({ ...file, revision, scope });
  }, [scope]);
  if (!access) return children;
  const { host, online, preview, onQuote } = access;
  const toDraft = () => {
    opener.current = null;
    setFile(undefined);
  };
  return (
    <OpenFile.Provider value={preview || !online ? open : undefined}>
      {children}
      <Dialog open={!!file} onOpenChange={(value) => { if (!value) setFile(undefined); }}>
        <DialogContent finalFocus={() => opener.current ?? false}
          className="flex h-[min(48rem,calc(var(--app-height,100dvh)-2rem))] w-[min(60rem,calc(100%-1rem))] max-w-none flex-col gap-0 overflow-hidden p-0 sm:max-w-none">
          <PhotoDraft.Provider value={attach && ((copy) => { toDraft(); attach(copy); })}>
            {file && <FilePanel key={file.destination} host={host} file={file} online={online} preview={preview}
              add={onQuote && ((citation) => { toDraft(); onQuote(citation); })} />}
          </PhotoDraft.Provider>
        </DialogContent>
      </Dialog>
    </OpenFile.Provider>
  );
}
