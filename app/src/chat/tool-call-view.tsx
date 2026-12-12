import { useId, useLayoutEffect, useMemo, useState } from 'react';
import { HugeiconsIcon, type IconSvgElement } from '@hugeicons/react';
import {
  AiBrainIcon,
  AlertCircleIcon,
  ArrowMoveUpRightIcon,
  ArrowRight01Icon,
  ComputerTerminal01Icon,
  Delete02Icon,
  File01Icon,
  FileEditIcon,
  Globe02Icon,
  Loading03Icon,
  Search01Icon,
  Settings02Icon,
  Shield01Icon,
  Wrench01Icon,
} from '@hugeicons/core-free-icons';
import {
  Confirmation,
  ConfirmationAction,
  ConfirmationActions,
  ConfirmationTitle,
} from '@/components/ai-elements/confirmation';
import { PathLabel } from '@/components/path-label';
import { cn } from '@/lib/utils';
import type { TranscriptToolCall } from './acp-transcript';
import { type NormalizedToolCall, normalizeToolCall, type ToolCategory } from './conventions';
import { ContentBlockView } from './content-block-view';
import type { ReportedEdit } from './changes';
import { EditView } from './edit-view';
import { requestEndText } from './pending-request';
import { exitText, terminalText } from './terminal-text';
import { useTranscriptContext } from './transcript-context';

const categoryIcon: Record<ToolCategory, IconSvgElement> = {
  read: File01Icon,
  edit: FileEditIcon,
  delete: Delete02Icon,
  move: ArrowMoveUpRightIcon,
  search: Search01Icon,
  execute: ComputerTerminal01Icon,
  fetch: Globe02Icon,
  think: AiBrainIcon,
  switch_mode: Settings02Icon,
  other: Wrench01Icon,
};

/** A command the Host runs for the agent: its output as text, and how it ended. */
function TerminalOutput({ terminalId, running }: { terminalId: string; running: boolean }) {
  const { root } = useTranscriptContext();
  const terminal = root?.terminals[terminalId];
  const output = terminal?.output;
  const text = useMemo(() => output ? terminalText(output).replace(/\n$/, '') : '', [output]);
  const status = terminal?.exit ? exitText(terminal.exit) : running ? 'Running…' : undefined;
  return (
    <div className="overflow-hidden rounded-md border bg-input-background" data-slot="terminal-output">
      <div className="flex items-center gap-2 border-b px-2 py-1 text-xs text-muted-foreground">
        <HugeiconsIcon icon={ComputerTerminal01Icon} strokeWidth={1.75} className="size-3" />
        <span>Terminal</span>
        {status && <span className="ml-auto">{status}</span>}
      </div>
      {terminal?.truncated && <p className="px-2 pt-1 text-xs text-muted-foreground">Earlier output isn't shown.</p>}
      {text && (
        <pre aria-label="Terminal output" className="max-h-80 overflow-auto px-2 py-1 font-mono text-xs/relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
          {text}
        </pre>
      )}
    </div>
  );
}

function AcpToolContent({ tool, reveal }: { tool: TranscriptToolCall; reveal?: ReportedEdit }) {
  return (
    <div className="mt-1.5 ml-5 flex flex-col gap-2" data-slot="tool-content">
      {tool.locations.map((location) => (
        <div key={`${location.path}:${location.line ?? ''}`} className="flex items-center gap-2 text-xs text-muted-foreground">
          <HugeiconsIcon icon={FileEditIcon} strokeWidth={1.75} className="size-3" />
          <PathLabel path={location.path} />
          {location.line != null && <span className="ml-auto tabular-nums">:{location.line}</span>}
        </div>
      ))}
      {tool.content.map((item, index) => {
        if (item.type === 'content') {
          return <ContentBlockView key={`content-${index}`} block={item.content} />;
        }
        if (item.type === 'diff') {
          return <EditView key={`diff-${index}`} diff={item} reveal={reveal?.index === index ? reveal : undefined} />;
        }
        // A link to the subagent's thread, which has a row of its own.
        if (item.type === 'session') return null;
        return (
          <TerminalOutput
            key={`terminal-${index}`}
            terminalId={item.terminalId}
            running={tool.status === 'pending' || tool.status === 'in_progress'}
          />
        );
      })}
    </div>
  );
}

/** How a permission request stopped waiting, as its tool call says. */
const permissionOutcome = (permission: NonNullable<TranscriptToolCall['permission']>) => {
  if (permission.status === 'pending') return undefined;
  if (permission.status !== 'answered') return requestEndText[permission.status];
  const chosen = permission.options.find(({ optionId }) => optionId === permission.selectedOptionId);
  return chosen ? `You chose ${chosen.name}` : 'Answered';
};

/**
 * A flat 1-line trace row for an ACP tool call (WVE-268): icon by `ToolKind`, normalized verb
 * and label, subtle failure mark instead of status badges, and on-demand detail expansion.
 * Pending permission requests render their approval actions directly underneath.
 */
export function ToolCallView({
  tool,
  normalized: given,
  onPermission,
  reveal,
}: {
  tool: TranscriptToolCall;
  reveal?: ReportedEdit;
  normalized?: NormalizedToolCall;
  onPermission(requestId: string, optionId: string): void;
}) {
  const [open, setOpen] = useState(!!reveal);
  useLayoutEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  const detailsId = useId();
  const normalized = given ?? normalizeToolCall(tool);
  const permission = tool.permission;
  const waiting = permission?.status === 'pending';
  const busy = normalized.active && !waiting;
  // The summary row is a single line. A decision needs the full command, including line breaks.
  let label = normalized.label;
  if (waiting) {
    if (normalized.category === 'execute' && normalized.command) label = normalized.command;
    else if (label === normalized.rawTitle && tool.title.trim()) label = tool.title;
  }
  const icon = busy
    ? Loading03Icon
    : normalized.failed
      ? AlertCircleIcon
      : categoryIcon[normalized.category];

  const rowInner = (
    <>
      <HugeiconsIcon
        icon={icon}
        strokeWidth={busy ? 2 : 1.75}
        className={cn(
          'size-3.5 shrink-0',
          busy && 'animate-spin text-muted-foreground motion-reduce:animate-none',
          normalized.failed ? 'text-destructive' : 'text-muted-foreground',
        )}
      />
      <span className={cn('flex min-w-0 flex-1 items-baseline gap-1.5', !waiting && 'truncate')}>
        {normalized.verb && (
          <span className={cn('shrink-0', normalized.failed ? 'text-destructive/80' : 'text-muted-foreground')}>
            {normalized.verb}
          </span>
        )}
        <span className={cn('min-w-0 font-medium', waiting ? 'whitespace-pre-wrap wrap-anywhere select-text' : 'truncate',
          (normalized.monospace || (waiting && normalized.category === 'execute')) && 'font-mono', normalized.failed ? 'text-destructive' : 'text-foreground')}>
          {label}
        </span>
        {normalized.detail && (
          <span className={cn('min-w-0 shrink text-muted-foreground', waiting ? 'wrap-anywhere' : 'truncate')}>{normalized.detail}</span>
        )}
      </span>
      {normalized.hasDetails && (
        <HugeiconsIcon
          icon={ArrowRight01Icon}
          strokeWidth={2}
          className={cn('ml-auto size-3 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none', open && 'rotate-90')}
        />
      )}
    </>
  );

  return (
    <div
      className={cn('min-w-0 text-xs', waiting && 'overflow-hidden rounded-xl border border-warning/30 bg-card')}
      data-slot="tool-row"
      data-category={normalized.category}
      data-status={tool.status}
    >
      {waiting && (
        <Confirmation className="border-0 px-3.5 py-2.5">
          <ConfirmationTitle className="flex items-center gap-2 font-medium">
            <HugeiconsIcon icon={Shield01Icon} strokeWidth={1.8} className="size-4" />
            Permission required
          </ConfirmationTitle>
        </Confirmation>
      )}
      <div className={waiting ? 'px-3.5 pt-2.5' : undefined}>
        {normalized.hasDetails
          ? (
            <button
              type="button"
              aria-expanded={open}
              aria-controls={detailsId}
              onClick={() => setOpen((was) => !was)}
              className="flex min-h-6 w-full min-w-0 items-center gap-2 rounded-sm py-0.5 text-left text-xs outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
            >
              {rowInner}
            </button>
          )
          : (
            <div className="flex min-h-6 w-full min-w-0 items-center gap-2 py-0.5 text-xs">
              {rowInner}
            </div>
          )}
        {open && normalized.hasDetails && (
          <div id={detailsId}>
            <AcpToolContent tool={tool} reveal={reveal} />
          </div>
        )}
      </div>
      {waiting && (
        <ConfirmationActions className="gap-2 px-3.5 pt-2.5 pb-3">
          {permission.options.map((option) => (
            <ConfirmationAction
              key={option.optionId}
              variant={option.kind.startsWith('reject') ? 'ghost' : 'outline'}
              size="lg"
              className="h-auto min-h-8 max-w-full rounded-lg px-2.5 py-1.5 whitespace-normal wrap-anywhere pointer-coarse:min-h-11"
              onClick={() => onPermission(permission.requestId, option.optionId)}
            >
              {option.name}
            </ConfirmationAction>
          ))}
        </ConfirmationActions>
      )}
      {permission && permission.status !== 'pending' && (
        <p className="mt-0.5 ml-5 text-xs text-muted-foreground" data-slot="permission-outcome">
          {permissionOutcome(permission)}
        </p>
      )}
    </div>
  );
}
