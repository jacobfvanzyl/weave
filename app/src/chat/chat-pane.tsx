import { Composer, type ComposerHandle } from './composer';
import type { ComposerFiles } from './composer-paths';
import { MessageActions } from './message-actions';
import { citationRow, CitationTarget, type CitationJump } from './citation-target';
import { QuoteSelection } from './quote-selection';
import { RequestNavigation, useRequestTargets } from './request-navigation';
import type { ReportedEdit } from './changes';
import { FindTarget, useThreadFind } from './thread-find';
import { deriveTimelineRows, type TimelineMessage, type TimelineRow, type WorkLogStep } from './timeline';
import { ThoughtStepView, WorkLogView } from './work-log-view';
import { VisualEntry } from './visual-entry';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PromptAttachment, QueuedPrompt } from '@/app/app-controller';
import { RequestDeadline } from '@/components/request-deadline';
import type { CreateElicitationResponse } from '@/chat/transcript-types';
import { HugeiconsIcon } from '@hugeicons/react';
import {
  AiBrainIcon,
  AlertCircleIcon,
  ArrowDownToLineIcon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
} from '@hugeicons/core-free-icons';
import type {
  AcpTranscript,
  EntryTimes,
  TranscriptClientTool,
  TranscriptCompaction,
  TranscriptEntry,
} from './acp-transcript';
import { isPrompt } from './acp-transcript';
import { ContentBlocksView } from './content-block-view';
import { ElicitationView } from './elicitation-view';
import { requestEndText, sentenceStart } from './pending-request';
import { PlanView } from './plan-view';
import { SessionMessageView, SubagentRowView } from './subagent-view';
import { ToolCallView } from './tool-call-view';
import { ThreadOutline } from './thread-outline';
import { TranscriptContext, type TranscriptContextValue } from './transcript-context';
import { Bubble, BubbleContent, BubbleGroup } from '@/components/ui/bubble';
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from '@/components/ai-elements/reasoning';
import { Empty, EmptyDescription, EmptyHeader } from '@/components/ui/empty';
import { Spinner } from '@/components/ui/spinner';
import { Marker, MarkerContent, MarkerIcon } from '@/components/ui/marker';
import {
  Message,
  MessageContent,
} from '@/components/ui/message';
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from '@/components/ui/message-scroller';
import { cn } from '@/lib/utils';

export type ChatPaneActions = {
  /** Paired native controls. Prompt and tool decisions use the same Thread connection. */
  native?: {
    busy: boolean;
    empty: string;
    status: React.ReactNode;
    controls: React.ReactNode;
    process(id: string): React.ReactNode;
  };
  readVisual?: import('@/app/app-controller').ThreadActions['readVisual'];
  setDraftText?(threadId: string, text: string): void;
  /** Starts a turn, or while one runs, steers it or queues the message. */
  send(text: string, attachments?: PromptAttachment[], intent?: 'queue'): Promise<void> | void;
  /** The Host can queue a message even when the running agent takes steers. */
  canChooseQueue?: boolean;
  removeQueued?(id: string): void;
  /** Starts the Host's paused queue again. */
  resumeQueue?(): Promise<void> | void;
  cancelTurn(): Promise<void> | void;
  respondToPermission(requestId: string, optionId: string): Promise<void> | void;
  respondToElicitation(requestId: string, response: CreateElicitationResponse): Promise<void> | void;
  setMode(modeId: string): Promise<void> | void;
  setConfigOption(optionId: string, value: string | boolean): Promise<void> | void;
};

function MessageEntryView({
  message,
  isStreaming,
  insertText,
}: {
  message: TimelineMessage & EntryTimes;
  isStreaming: boolean;
  insertText?: (text: string) => void;
}) {
  const isUser = message.role === 'user';
  const author = isUser ? 'You' : 'Assistant';
  const note = [message.steer ? 'Steered into the turn' : undefined, message.origin ? `From ${message.origin}` : undefined]
    .filter(Boolean)
    .join(' · ');
  return (
    <Message role="article" tabIndex={-1} aria-label={author} align={isUser ? 'end' : 'start'} data-transcript-entry={message.id}>
      <MessageContent>
        <h3 className="sr-only">{author}</h3>
        {note && <span className="text-xs text-muted-foreground" data-slot="message-origin">{note}</span>}
        <BubbleGroup className={cn(isUser && 'w-full')}>
          {message.chunks.map((chunk, index) => {
            if (chunk.kind === 'thought') {
              return (
                <Reasoning
                  key={`${chunk.messageId ?? 'thought'}-${index}`}
                  isStreaming={isStreaming}
                >
                  <ReasoningTrigger>
                    <HugeiconsIcon data-icon="inline-start" icon={AiBrainIcon} strokeWidth={1.75} />
                    Thinking
                  </ReasoningTrigger>
                  <ReasoningContent>
                    <ContentBlocksView blocks={chunk.content} isStreaming={isStreaming && index === message.chunks.length - 1} />
                  </ReasoningContent>
                </Reasoning>
              );
            }
            return (
              <Bubble
                data-source-message={message.source?.messageId ?? message.id}
                data-source-chunk={(message.source?.firstChunk ?? 0) + index}
                key={`${chunk.messageId ?? 'message'}-${index}`}
                align={isUser ? 'end' : 'start'}
                variant={isUser ? 'sidebar' : 'ghost'}
                className={isUser ? 'w-max max-w-[90%]' : 'w-full'}
              >
                <BubbleContent className={isUser ? 'squircle min-h-10.5 min-w-11 w-max border-0 px-3.5 py-2.5' : 'w-full'}>
                  <ContentBlocksView blocks={chunk.content} prompt={isUser} isStreaming={isStreaming && index === message.chunks.length - 1} />
                </BubbleContent>
              </Bubble>
            );
          })}
        </BubbleGroup>
        {message.optimistic && (
          <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"><Spinner aria-hidden className="size-4" />Sending…</span>
        )}
        {!message.optimistic && (!isStreaming || isUser) && <MessageActions message={message} insertText={insertText} />}
      </MessageContent>
    </Message>
  );
}

function compactionLabel(status: TranscriptCompaction['status']) {
  switch (status) {
    case 'completed':
      return 'Context compacted';
    case 'in_progress':
      return 'Compacting context';
    case 'failed':
      return 'Context compaction failed';
    case 'cancelled':
      return 'Context compaction cancelled';
    default:
      return `Context compaction: ${status.replaceAll('_', ' ')}`;
  }
}

function CompactionView({ entry }: { entry: TranscriptCompaction }) {
  const isRunning = entry.status === 'in_progress';
  const isFailed = entry.status === 'failed';
  return (
    <Marker
      variant="separator"
      data-slot="compaction"
      className={cn(isFailed && 'text-destructive')}
    >
      <MarkerIcon>
        {isRunning
          ? <Spinner aria-hidden className="size-3.5" />
          : isFailed
            ? <HugeiconsIcon icon={AlertCircleIcon} strokeWidth={1.75} />
            : entry.status === 'cancelled'
              ? <HugeiconsIcon icon={Cancel01Icon} strokeWidth={1.75} />
              : <HugeiconsIcon icon={CheckmarkCircle02Icon} strokeWidth={1.75} />}
      </MarkerIcon>
      <MarkerContent>
        {compactionLabel(entry.status)}
        {entry.error ? ` — ${entry.error}` : null}
      </MarkerContent>
    </Marker>
  );
}

/** A client tool call another client runs: the agent waits on it, and nobody answers it here. */
function ClientToolView({ entry }: { entry: TranscriptClientTool }) {
  const runner = sentenceStart(entry.runner);
  const text = entry.status === 'pending'
    ? `Waiting for ${entry.runner} to run ${entry.tool}`
    : entry.status === 'answered' || entry.status === 'elsewhere'
      ? `${runner} ran ${entry.tool}`
      : entry.status === 'cancelled'
        ? `${runner} didn't run ${entry.tool}`
        : requestEndText[entry.status];
  return (
    <Marker variant="border" data-slot="client-tool">
      <MarkerIcon>
        {entry.status === 'pending' ? <Spinner aria-hidden className="size-3.5" /> : <HugeiconsIcon icon={CheckmarkCircle02Icon} strokeWidth={1.75} />}
      </MarkerIcon>
      <MarkerContent>{text}</MarkerContent>
    </Marker>
  );
}

// Entries don't change once written, apart from the one streaming, so each renders only when it does.
const EntryView = memo(function EntryView({
  entry,
  transcript,
  actions,
  attached,
  finding,
  isStreaming,
  insertText,
}: {
  entry: TranscriptEntry;
  transcript: AcpTranscript;
  actions: ChatPaneActions;
  attached: boolean;
  finding: boolean;
  isStreaming: boolean;
  insertText?: (text: string) => void;
}) {
  switch (entry.kind) {
    case 'visual':
      return <VisualEntry entry={entry} read={actions.readVisual} attached={attached} finding={finding} />;
    case 'message':
      return <MessageEntryView message={entry} isStreaming={isStreaming} insertText={insertText} />;
    case 'tool':
      return <ToolCallView tool={entry} onPermission={actions.respondToPermission} />;
    case 'plan':
      return <PlanView plan={entry} />;
    case 'compaction':
      return <CompactionView entry={entry} />;
    case 'elicitation':
      return <ElicitationView entry={entry} onRespond={actions.respondToElicitation} />;
    case 'client-tool':
      return <ClientToolView entry={entry} />;
    case 'diagnostic':
      if (entry.processId && actions.native) return actions.native.process(entry.processId);
      return (
        <Marker variant="border" className={cn(entry.severity === 'error' && 'text-destructive', entry.severity === 'warning' && 'text-warning')}>
          <MarkerContent>{entry.title}{entry.detail ? ` — ${entry.detail}` : ''}</MarkerContent>
        </Marker>
      );
    case 'subagent':
      return <SubagentRowView entry={entry} />;
    case 'session-message':
      return <SessionMessageView entry={entry} transcript={transcript} />;
  }
}, (previous, next) =>
  previous.entry === next.entry
  && previous.isStreaming === next.isStreaming
  && (previous.entry.kind !== 'visual' || (previous.attached === next.attached && previous.finding === next.finding))
  && (previous.entry.kind === 'message' ? previous.insertText === next.insertText : previous.actions === next.actions)
  // Only messages between threads read the transcript around them, for its subagents' names.
  && (previous.entry.kind !== 'session-message' || previous.transcript.subagents === next.transcript.subagents));

/**
 * A prompt that arrives while the thread is open moves to the top of the view, as one sent here
 * does. Those replayed as it opens or catches up aren't anchors, so the view stays at the end:
 * the replay renders a frame at a time, and a frame holding one would pull the view to it.
 */
const isScrollAnchor = (entry: TranscriptEntry) =>
  entry.kind === 'message' && entry.role === 'user' && !entry.replayed;

/**
 * As a turn ends it folds to its prompt, a "Worked for" row and its answer (WVE-218), and its
 * prompt comes back to the top of the view, as it showed when it was sent, rather than leaving
 * the answer where it was and everything above it to fall by what folded (WVE-235). Only while
 * the turn is on screen: a reader up in older history stays where they are. A turn that failed
 * doesn't fold, so nothing moves for it.
 */
function TurnEndHold({ model, running }: { model: AcpTranscript; running: boolean }) {
  const { anchorMessage } = useMessageScroller();
  const wasRunning = useRef(running);
  useLayoutEffect(() => {
    const ended = wasRunning.current && !running;
    wasRunning.current = running;
    if (!ended) return;
    const prompt = [...model.entries].reverse().find(isPrompt);
    if (!prompt || model.turnEnds[prompt.id]?.end === 'failed') return;
    anchorMessage(prompt.id);
  }, [anchorMessage, model, running]);
  return null;
}

export function ChatPane({
  title,
  model,
  actions,
  queued = [],
  queuePaused = false,
  canSteer = false,
  canAttachImages = false,
  canAttachTextFiles = false,
  files,
  readOnly = false,
  root,
  onOpenSubagent,
  focusRequest,
  findRequest,
  closeOutline,
  revealEdit,
  focused = true,
  discardDraftOnUnmount,
  draftKey,
  composerRef,
  loading = false,
  attached = true,
}: {
  title?: string;
  model: AcpTranscript;
  actions: ChatPaneActions;
  attached?: boolean;
  queued?: QueuedPrompt[];
  queuePaused?: boolean;
  canSteer?: boolean;
  canAttachImages?: boolean;
  canAttachTextFiles?: boolean;
  files?: ComposerFiles;
  /** Shows the transcript without a composer, as a subagent's is shown. */
  readOnly?: boolean;
  /** The thread's own transcript, when `model` is one of its subagents'. */
  root?: AcpTranscript;
  onOpenSubagent?(threadId: string): void;
  focusRequest?: number;
  /** A request from this thread's menu. A key command only belongs to the focused Block. */
  findRequest?: number;
  /** Present while this pane's outline is open. */
  closeOutline?(): void;
  revealEdit?: ReportedEdit;
  focused?: boolean;
  discardDraftOnUnmount?: boolean;
  draftKey?: string;
  composerRef?: React.RefObject<ComposerHandle | null>;
  /**
   * Its history is still replaying as it opens: a spinner shows until it's in, and then the
   * transcript, at its end, without having been laid out a frame at a time.
   */
  loading?: boolean;
}) {
  const running = model.turn.status === 'running';
  const rows = useMemo(
    () => loading ? [] : deriveTimelineRows(model.entries, running, { turnEnds: model.turnEnds, subagents: model.subagents }),
    [loading, model.entries, model.turnEnds, model.subagents, running],
  );
  const localComposer = useRef<ComposerHandle>(null);
  const composer = composerRef ?? localComposer;
  const insertText = useCallback((text: string) => composer.current?.insertText(text), []);
  const find = useThreadFind(rows, focused, findRequest, loading);
  const requests = useRequestTargets(loading ? undefined : model);
  // Which work logs are open is this pane's to keep while the thread is on screen, and no more:
  // each folds again when the thread is shown again.
  const [opened, setOpened] = useState<{ threadId: string; logs: ReadonlySet<string> }>(() => ({ threadId: model.threadId, logs: new Set() }));
  const openLogs = opened.threadId === model.threadId ? opened.logs : undefined;
  const folds = useMemo(() => new Map(rows.flatMap(row =>
    row.kind === 'work-log' && row.continuationOf ? [[row.id, row.continuationOf] as const] : [])), [rows]);
  const foldId = (id: string) => folds.get(id) ?? id;
  const revealedLog = find.current && foldId(find.current.rowId);
  const setLogOpen = (id: string, open: boolean) => setOpened((current) => {
    const logs = new Set(current.threadId === model.threadId ? current.logs : []);
    if (open) logs.add(foldId(id));
    else logs.delete(foldId(id));
    return { threadId: model.threadId, logs };
  });
  const [jump, setJump] = useState<CitationJump>();
  const activeJump = jump?.threadId === model.threadId && !find.current ? jump : undefined;
  useEffect(() => {
    if (!jump) return;
    const timer = setTimeout(() => setJump(undefined), 3000);
    return () => clearTimeout(timer);
  }, [jump]);
  // A Changes sheet can point into a collapsed group. Open just that work log and tool,
  // leaving other disclosures and the composer's draft alone.
  const [target, setTarget] = useState<ReportedEdit>();
  useLayoutEffect(() => {
    if (!revealEdit) return;
    if (find.current) find.close();
    const log = rows.find((row) => row.kind === 'work-log' && row.steps.some(({ id }) => id === revealEdit.entryId));
    if (log) setLogOpen(log.id, true);
    setTarget(revealEdit);
  }, [revealEdit]);

  const streamingId = running ? model.entries.at(-1)?.id : undefined;
  const thread = root ?? model;
  const context = useMemo<TranscriptContextValue>(() => ({ title, root: thread, openSubagent: onOpenSubagent }), [title, thread, onOpenSubagent]);
  const renderEntry = (entry: TranscriptEntry) => (
    <EntryView entry={entry} transcript={model} actions={actions} attached={attached} isStreaming={entry.id === streamingId}
      finding={find.current?.messageId === entry.id}
      insertText={readOnly ? undefined : insertText} />
  );
  const renderStep = (step: WorkLogStep) => {
    switch (step.kind) {
      case 'tool':
        return <ToolCallView tool={step.entry} reveal={step.id === target?.entryId ? target : undefined} normalized={step.normalized} onPermission={actions.respondToPermission} />;
      case 'thought':
        return <ThoughtStepView message={step.entry} summary={step.summary} isStreaming={step.entry.id === streamingId} />;
      default:
        return renderEntry(step.entry);
    }
  };
  const renderRow = (row: TimelineRow) => {
    if (row.kind === 'work-log') {
      const id = foldId(row.id);
      const revealed = id === revealedLog;
      return (
        <WorkLogView
          row={row}
          open={revealed || Boolean(openLogs?.has(id))}
          onOpenChange={(open) => {
            if (revealed && !open) find.close();
            if (!open && activeJump && foldId(activeJump.rowId) === id) setJump(undefined);
            if (!open && target && rows.some(r => r.kind === 'work-log' && foldId(r.id) === id &&
              r.steps.some(step => step.id === target.entryId))) setTarget(undefined);
            setLogOpen(row.id, open);
          }}
          renderStep={renderStep}
        />
      );
    }
    if (row.kind === 'tool') {
      return <ToolCallView tool={row.entry} reveal={row.id === target?.entryId ? target : undefined} normalized={row.normalized} onPermission={actions.respondToPermission} />;
    }
    return renderEntry(row.entry);
  };
  return (
    <TranscriptContext.Provider value={context}>
      <div
        aria-busy={running}
        className="flex min-h-0 flex-1 flex-col bg-chat-background"
        data-slot="chat-pane"
      >
        {running && (
          <span className="sr-only" role="status" aria-live="polite">
            Agent response in progress.
          </span>
        )}
        {find.bar}
        {loading ? (
          <div className="flex min-h-0 flex-1 items-center justify-center" data-slot="chat-loading">
            <Spinner aria-label="Loading the thread" className="h-8 w-11" />
          </div>
        ) : <MessageScrollerProvider autoScroll={!find.current && !activeJump}>
          <MessageScroller className="flex-1">
            <MessageScrollerViewport ref={find.viewport} aria-label={title ? `Messages in ${title}` : undefined}>
              <MessageScrollerContent className="mx-auto w-full max-w-4xl gap-4 px-3 py-5 sm:px-5">
                {rows.map((row) => row.kind === 'work-log' && row.continuationOf &&
                  !openLogs?.has(row.continuationOf) && row.continuationOf !== revealedLog ? null : (
                  <MessageScrollerItem
                    key={row.id}
                    messageId={row.id}
                    {...requests.get(row.id)}
                    {...(row.kind === 'message' && row.entry.role === 'user' ? {
                      tabIndex: -1, className: 'rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-ring/60',
                    } : {})}
                    scrollAnchor={row.kind === 'message' && isScrollAnchor(row.entry)}
                  >
                    {requests.has(row.id) && <RequestDeadline pendingId={requests.get(row.id)?.['data-request-id']} />}
                    {renderRow(row)}
                  </MessageScrollerItem>
                ))}
                {model.entries.length === 0 && (
                  <Empty className="min-h-48 rounded-none p-0">
                    <EmptyHeader>
                      <EmptyDescription>{actions.native?.empty ?? 'Start a conversation with the agent.'}</EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}
              </MessageScrollerContent>
            </MessageScrollerViewport>
            <QuoteSelection viewport={find.viewport} insertText={readOnly ? undefined : insertText}
              onCite={readOnly ? undefined : (citation) => composer.current?.cite(citation)} />
            {find.current
              ? <FindTarget hit={find.current} viewport={find.viewport} />
              : activeJump ? <CitationTarget jump={activeJump} viewport={find.viewport} />
              : <TurnEndHold model={model} running={running} />}
          </MessageScroller>
          {closeOutline && <ThreadOutline rows={rows} viewport={find.viewport} close={closeOutline}
            beforeJump={() => { if (find.bar) find.close(); }} />}
          {/* A floating arrow can cover a form field or a selection in the last visible row. */}
          <div data-slot="transcript-navigation"
            className="@container mx-auto flex w-full max-w-4xl shrink-0 items-center justify-center gap-1 px-3 sm:px-5">
            <RequestNavigation
              threadId={model.threadId}
              requests={requests}
              rows={rows}
              viewport={find.viewport}
              finding={Boolean(find.bar)}
            />
            <MessageScrollerButton docked variant="ghost" size="sm" aria-label="Jump to latest message"
              className="h-7 gap-1 rounded-full border-border/70 bg-background/60 px-2.5 text-muted-foreground pointer-coarse:h-10">
              <HugeiconsIcon icon={ArrowDownToLineIcon} strokeWidth={2} />
              Latest
            </MessageScrollerButton>
          </div>
        </MessageScrollerProvider>}
        {actions.native?.controls}
        {!readOnly && <Composer
          title={title}
          key={draftKey ?? model.threadId}
          ref={composer}
          focused={focused}
          draftKey={draftKey}
          onJump={(citation, unavailable) => {
            const row = citationRow(rows, citation);
            if (!row) {
              setJump(undefined);
              unavailable();
              return;
            }
            if (find.bar) find.close();
            if (row.kind === 'work-log') setLogOpen(row.id, true);
            setJump({ threadId: model.threadId, rowId: row.id, citation, unavailable });
          }}
          model={model}
          actions={actions}
          attached={attached}
          queued={queued}
          queuePaused={queuePaused}
          canSteer={canSteer}
          canAttachImages={canAttachImages}
          canAttachTextFiles={canAttachTextFiles}
          files={files}
          focusRequest={focusRequest}
          discardDraftOnUnmount={discardDraftOnUnmount}
        />}
      </div>
    </TranscriptContext.Provider>
  );
}
