import { createCjkPlugin } from '@streamdown/cjk';
import { createCodePlugin } from '@streamdown/code';
import { memo, useMemo, type ComponentProps } from 'react';
import {
  Block,
  type BlockProps,
  defaultComponents,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  type ExtraProps,
  Streamdown,
  type StreamdownProps,
} from 'streamdown';
import '@/markdown/reply.css';
import { withInsights } from '@/chat/conventions/insight';
import { LinkConfirmation } from '@/components/external-link';
import { cn } from '@/lib/utils';
import { type AlertKind, alerts } from '@/markdown/alerts';
import { BlockSource } from '@/markdown/block-source';
import { ReplyCode } from '@/markdown/code';
import { ReplyTable } from '@/markdown/table';
import { scrollToFragment, useReplyFragments } from '@/markdown/fragments';
import { imagesAsLinks } from '@/markdown/images-as-links';
import { inlineHtml, sanitize } from '@/markdown/inline-html';
import { mathPlugin, withMath } from '@/markdown/math';
import { MermaidSource, mermaidPlugin } from '@/markdown/mermaid';

export type MessageResponseProps = StreamdownProps;

const remarkPlugins = [...Object.values(defaultRemarkPlugins), inlineHtml, imagesAsLinks, alerts];
// `raw` parses only the HTML `inlineHtml` kept; sanitizing to Markdown's elements and that HTML,
// and hardening links, follow.
const rehypePlugins = [defaultRehypePlugins.raw, sanitize, defaultRehypePlugins.harden];

/** Catppuccin Latte for light and Mocha for dark. */
const plugins: StreamdownProps['plugins'] = {
  cjk: createCjkPlugin(),
  code: createCodePlugin({ themes: ['catppuccin-latte', 'catppuccin-mocha'] }),
  math: mathPlugin,
  mermaid: mermaidPlugin,
};

const mermaid: StreamdownProps['mermaid'] = { errorComponent: MermaidSource };

/** Use the app's clipboard controls. Streamdown handles diagram pan, zoom and fullscreen. */
const controls: StreamdownProps['controls'] = {
  code: { copy: false, download: false },
  mermaid: { copy: false, download: false, fullscreen: false, panZoom: true },
};

const linkSafety: StreamdownProps['linkSafety'] = { enabled: true, renderModal: (props) => <LinkConfirmation {...props} /> };

/** What Streamdown passes a component besides the element's own props: its Markdown node. */
type Rendered<T extends keyof React.JSX.IntrinsicElements> = ComponentProps<T> & ExtraProps;

/** Each alert kind's label and colour, after GitHub's. */
const ALERTS: Record<AlertKind, { label: string; className: string }> = {
  insight: { label: 'Insight', className: 'border-primary [&>[data-slot=alert-label]]:text-primary [&>p]:whitespace-pre-line' },
  note: { label: 'Note', className: 'border-info [&>[data-slot=alert-label]]:text-info' },
  tip: { label: 'Tip', className: 'border-success [&>[data-slot=alert-label]]:text-success' },
  important: { label: 'Important', className: 'border-primary [&>[data-slot=alert-label]]:text-primary' },
  warning: { label: 'Warning', className: 'border-warning [&>[data-slot=alert-label]]:text-warning' },
  caution: { label: 'Caution', className: 'border-destructive [&>[data-slot=alert-label]]:text-destructive' },
};

/**
 * Markdown headings stepped proportionally above `text-sm` prose so `#` and `##` stay grounded
 * inside compact thread Blocks instead of Streamdown's large document defaults.
 */
const heading = (Tag: 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6', size: string, level: number) =>
  ({ node: _node, className, ...props }: Rendered<typeof Tag>) => (
    <Tag aria-level={Math.min(6, level + 3)} className={cn('font-heading font-semibold tracking-tight text-balance', size, className)} data-streamdown={`heading-${level}`} {...props} />
  );

// Use actual paragraph boxes for vertical rhythm. Streamdown's automatic direction
// wrapper otherwise uses display: contents, which loses the gap between paragraphs.
function ReplyBlock({ dir, ...props }: BlockProps) {
  return (
    <div dir={dir} data-reply-block="">
      <BlockSource value={props.content}><Block {...props} /></BlockSource>
    </div>
  );
}

const markdownComponents: StreamdownProps['components'] = {
  ol: ({ node, start = 1, ...props }: Rendered<'ol'>) => {
    const count = node?.children.filter((item) => item.type === 'element' && item.tagName === 'li').length ?? 1;
    const digits = String(start + count - 1).length;
    return <ol {...props} start={start} style={{ paddingInlineStart: `calc(${digits}ch + 1em)` }} />;
  },
  ul: ({ node: _node, ...props }: Rendered<'ul'>) => <ul {...props} />,
  li: ({ node: _node, ...props }: Rendered<'li'>) => <li {...props} />,
  hr: () => <hr className="border-border" />,
  strong: ({ node: _node, ...props }: Rendered<'strong'>) => <strong className="font-semibold" {...props} />,
  code: (props: Rendered<'code'>) => <ReplyCode {...props} renderMarkdown={(source) => <MessageResponse>{source}</MessageResponse>} />,
  inlineCode: (props: Rendered<'code'>) => <defaultComponents.code {...props} dir="ltr" />,
  h1: heading('h1', 'text-lg', 1),
  h2: heading('h2', 'text-base', 2),
  h3: heading('h3', 'text-sm', 3),
  h4: heading('h4', 'text-sm', 4),
  h5: heading('h5', 'text-sm', 5),
  h6: heading('h6', 'text-sm', 6),
  // A link within the message, such as a footnote's, scrolls to its target; every other link
  // asks before it opens.
  a: ({ node, href, ...props }: Rendered<'a'>) => href?.startsWith('#')
    ? <a href={href} data-fragment={href.slice(1)} onClick={scrollToFragment} {...props} />
    : <defaultComponents.a node={node} href={href} {...props} />,
  // A GitHub alert, which `alerts` marks with its kind: labelled and coloured, not a plain quote.
  blockquote: ({ node, className, children, ...props }: Rendered<'blockquote'> & { 'data-alert'?: AlertKind }) => {
    const alert = props['data-alert'] && ALERTS[props['data-alert']];
    if (!alert) return <blockquote className={cn('border-s-2 border-muted-foreground/45 ps-3', className)} {...props}>{children}</blockquote>;
    return (
      <blockquote role="note" aria-label={alert.label} className={cn('border-s-2 ps-3', alert.className, className)} {...props}>
        <p className="mb-1 font-semibold" data-slot="alert-label">{alert.label}</p>
        {children}
      </blockquote>
    );
  },
  table: ReplyTable,
  thead: ({ node: _node, ...props }: Rendered<'thead'>) => <thead data-streamdown="table-header" {...props} />,
  tbody: ({ node: _node, ...props }: Rendered<'tbody'>) => <tbody data-streamdown="table-body" {...props} />,
  tr: ({ node: _node, ...props }: Rendered<'tr'>) => <tr data-streamdown="table-row" {...props} />,
  th: ({ node: _node, className, ...props }: Rendered<'th'>) => (
    <th className={cn('border-b border-muted-foreground/35 pb-1.5 pe-5 text-start font-semibold whitespace-nowrap last:pe-0', className)} data-streamdown="table-header-cell" {...props} />
  ),
  td: ({ node: _node, className, ...props }: Rendered<'td'>) => (
    <td className={cn('border-b border-border/50 py-1 pe-5 align-top last:pe-0 in-[tr:last-child]:border-0', className)} data-streamdown="table-cell" {...props} />
  ),
};

/**
 * AI Elements' streaming Markdown response, for agent text, which is untrusted: raw HTML shows as
 * text, links open only once the person confirms them, code is highlighted, math typeset and
 * Mermaid diagrams drawn, all inert.
 */
export const MessageResponse = memo(
  ({ className, children, isAnimating = false, ...props }: MessageResponseProps) => {
    const markdown = useMemo(
      () => (typeof children === 'string' ? withMath(withInsights(children), { streaming: isAnimating }) : children),
      [children, isAnimating],
    );
    const { root, scope } = useReplyFragments(markdown);
    return (
      <div ref={root} data-slot="message-response" data-fragment-scope={scope}
        className={cn('min-w-0 max-w-full text-sm/relaxed [overflow-wrap:break-word]', className)}>
        <Streamdown
          BlockComponent={ReplyBlock}
          className="reply-body space-y-0"
          dir="auto"
          remarkPlugins={remarkPlugins}
          rehypePlugins={rehypePlugins}
          linkSafety={linkSafety}
          plugins={plugins}
          mermaid={mermaid}
          controls={controls}
          isAnimating={isAnimating}
          {...props}
          components={{ ...markdownComponents, ...props.components }}
        >
          {markdown}
        </Streamdown>
      </div>
    );
  },
);

MessageResponse.displayName = 'MessageResponse';
