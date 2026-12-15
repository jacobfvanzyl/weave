import { createContext, useContext, useId, useState, type ComponentProps, type ReactNode } from 'react';
import { HugeiconsIcon } from '@hugeicons/react';
import { TextWrapIcon, ViewIcon } from '@hugeicons/core-free-icons';
import { CodeBlock, defaultComponents, useIsCodeFenceIncomplete, type ExtraProps } from 'streamdown';
import { useCodeWrapDefault } from '@/app/appearance';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { useBlockSource } from './block-source';
import { replyPanel } from './reply-panel';
import { Diagram } from './diagram';
import { CopyIcon, useCopy } from './copy';

function fenceTitle(meta: string) {
  const named = /(?:^|\s)(?:file(?:name)?|title)=(?:"([^"]+)"|'([^']+)'|([^\s"']+))/i.exec(meta);
  return named?.[1] ?? named?.[2] ?? named?.[3]
    ?? meta.split(/\s+/).find((part) => /^[\w./@-]+\.\w+$/.test(part));
}

// Keep the authored label even when a close match is more useful for highlighting.
function grammar(language: string, title?: string) {
  const token = (language || title?.split('.').at(-1) || 'text').toLowerCase();
  if (token === 'gitignore' || token === 'env') return 'ini';
  if (token === 'patch') return 'diff';
  return token;
}

const InPreview = createContext(false);
type Preview = (text: string) => ReactNode;

export function ReplyCode({ renderMarkdown, ...props }: ComponentProps<'code'> & ExtraProps & { renderMarkdown: Preview }) {
  const original = useBlockSource(props.node);
  const streaming = useIsCodeFenceIncomplete();
  const language = /(?:^|\s)language-(\S+)/.exec(props.className ?? '')?.[1] ?? '';
  if (!('data-block' in props) || language === 'math' || typeof props.children !== 'string') {
    return <defaultComponents.code {...props} />;
  }
  const incomplete = streaming || hasOpenFence(original);
  if (language === 'mermaid') {
    return <Diagram raw={props.children} arriving={incomplete}><defaultComponents.code {...props} /></Diagram>;
  }
  const meta = props.node?.properties.metastring;
  return <SourceCode incomplete={incomplete} renderMarkdown={renderMarkdown} raw={props.children} language={language} meta={typeof meta === 'string' ? meta : ''} />;
}

// Streamdown stops reporting an unfinished fence once the turn stops. A shorter fence in
// a Markdown example does not close the outer one, even if it is the last line received.
function hasOpenFence(source?: string) {
  const opener = source && /^[ \t]*(~{3,}|`{3,})/.exec(source)?.[1];
  if (!source || !opener) return false;
  const last = source.slice(source.lastIndexOf('\n') + 1).trim().replace(/^(?:>\s*)+/, '');
  return !source.includes('\n') || !last.startsWith(opener) || !/^(`{3,}|~{3,})$/.test(last);
}

function SourceCode({ raw, language, meta, renderMarkdown, incomplete }: {
  raw: string; language: string; meta: string; renderMarkdown: Preview; incomplete: boolean;
}) {
  const nested = useContext(InPreview);
  const previewId = useId();
  const [preview, setPreview] = useState(false);
  const defaultWrap = useCodeWrapDefault();
  const [override, setWrap] = useState<boolean>();
  const wrap = override ?? defaultWrap;
  const { result, copy } = useCopy();
  const canPreview = !nested && !incomplete && /^(md|markdown)$/i.test(language);
  const showPreview = canPreview && preview;
  const title = fenceTitle(meta);
  const label = language || 'text';
  const start = /(?:^|\s)start=(\d+)\b/.exec(meta)?.[1];
  // The Markdown renderer adds a newline after the body. Other whitespace belongs to the code.
  const code = raw.replace(/\n$/, '');

  return (
    <div role="group" aria-label={title ?? label} data-slot="code-frame" data-wrap={wrap} dir="ltr"
      className="@container/code min-w-0 overflow-hidden rounded-lg border border-border/80 bg-input-background">
      <div data-reply-action="" className="flex min-h-9 items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground select-none">
        <span className={cn('ms-1 max-w-1/3 truncate font-mono', title && 'rounded bg-info/10 px-1 text-info')} title={label}>
          {label}
        </span>
        {title && <bdi title={title} className="min-w-0 truncate font-mono text-foreground">{title}</bdi>}
        <span aria-live="polite" className={cn('ms-auto shrink-0', result && !result.ok && 'text-destructive')}>{result?.label}</span>
        {canPreview && (
          <Button type="button" variant="ghost" size="icon" aria-label="Preview Markdown" title="Preview Markdown"
            aria-pressed={preview} aria-controls={previewId}
            className="aria-pressed:bg-accent aria-pressed:text-foreground pointer-coarse:size-10"
            onClick={() => setPreview(!preview)}>
            <HugeiconsIcon icon={ViewIcon} strokeWidth={1.75} />
          </Button>
        )}
        <Button type="button" variant="ghost" size="icon" aria-label="Wrap lines" title="Wrap lines" aria-pressed={wrap}
          className="aria-pressed:bg-accent aria-pressed:text-foreground pointer-coarse:size-10" onClick={() => setWrap(!wrap)}>
          <HugeiconsIcon icon={TextWrapIcon} strokeWidth={1.75} />
        </Button>
        <Button type="button" variant="ghost" size="icon" className="pointer-coarse:size-10"
          aria-label="Copy code" title="Copy code" onClick={() => void copy(code)}>
          <CopyIcon result={result} />
        </Button>
      </div>
      <div className={cn('grid min-w-0 grid-cols-1', showPreview && '@2xl/code:grid-cols-2')}>
        <CodeBlock code={raw} language={grammar(language, title)} isIncomplete={incomplete}
          startLine={Number(start) || undefined} lineNumbers={Boolean(start)} />
        {canPreview && (
          <section id={previewId} aria-label="Markdown preview" data-reply-panel="" hidden={!showPreview}
            ref={replyPanel(() => setPreview(true))}
            className="max-h-96 min-w-0 overflow-auto border-t bg-chat-background p-3 @2xl/code:border-s @2xl/code:border-t-0">
            {showPreview && <InPreview value>
              <Document text={code} renderMarkdown={renderMarkdown} />
            </InPreview>}
          </section>
        )}
      </div>
    </div>
  );
}

/** A front matter block is metadata, never a heading or an instruction to the renderer. */
function Document({ text, renderMarkdown }: { text: string; renderMarkdown: Preview }) {
  const header = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (!header) return renderMarkdown(text);
  return (
    <>
      <details className="mb-3 text-xs text-muted-foreground">
        <summary>Document metadata</summary>
        <pre className="whitespace-pre-wrap wrap-anywhere">{header[1]}</pre>
      </details>
      {renderMarkdown(text.slice(header[0].length))}
    </>
  );
}
