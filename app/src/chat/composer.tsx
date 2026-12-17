import { Spinner } from '@/components/ui/spinner';
import { useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type Ref } from 'react';
import type { QueuedPrompt } from '@/app/app-controller';
import type { SessionConfigOption } from '@/chat/transcript-types';
import { HugeiconsIcon } from '@hugeicons/react';
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, Cancel01Icon, PlayListAddIcon, SendIcon, StopIcon } from '@hugeicons/core-free-icons';
import type { AcpTranscript } from './acp-transcript';
import type { ChatPaneActions } from './chat-pane';
import { composerDrafts, discardComposerDraft, submitComposerDraft, watchComposerDraft, writeComposerDraft, type ComposerDraft, type UnsentMessage } from './composer-drafts';
import { draftPrompt, type Citation, type MessageCitation, type ReviewCitation } from './citation';
import { Annotations } from '@/review/annotation';
import { CitationEditor } from './citation-editor';
import { softKeyboard } from '@/app/use-soft-keyboard';
import { useBlockCommand } from '@/app/block-commands';
import { keysLabel } from '@/app/commands';
import type { ComposerFiles } from './composer-paths';
import { useComposerSuggestions } from './composer-suggestions';
import { addUnsentFiles, AttachmentPicker, ComposerAttachments, useComposerAttachments } from './composer-attachments';
import { documentName } from './prompt-text-files';
import { Alert, AlertAction, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import {
  PromptInput,
  PromptInputBody,
  PromptInputFooter,
  PromptInputTextarea,
  PromptInputTools,
} from '@/components/ai-elements/prompt-input';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { Field, FieldGroup, FieldLabel } from '@/components/ui/field';
import { Context, ContextContent, ContextTrigger } from '@/components/ai-elements/context';

const selectOptions = (option: Extract<SessionConfigOption, { type: 'select' }>) =>
  option.options.flatMap((item) => 'options' in item ? item.options : [item]);

const selectedOptionName = (
  option: Extract<SessionConfigOption, { type: 'select' }>,
) => selectOptions(option).find(({ value }) => value === option.currentValue)?.name ?? option.currentValue;

const compactBooleanName = (name: string) => name.replace(/\s+mode$/i, '');

function ConfigControls({
  model,
  actions,
}: {
  model: AcpTranscript;
  actions: ChatPaneActions;
}) {
  const legacyModeControlId = '__legacy-mode__';
  const [activeSelectId, setActiveSelectId] = useState<string | null>(null);
  const hasConfigMode = model.configOptions.some(
    (option) => option.category === 'mode' || option.id === 'mode',
  );
  const legacyMode = !hasConfigMode && model.availableModes.length > 0
    ? model.availableModes.find(({ id }) => id === model.currentModeId)
    : undefined;
  const hasLegacyModeControl = !hasConfigMode && model.availableModes.length > 0;
  const activeSelect = model.configOptions.find(
    (option): option is Extract<SessionConfigOption, { type: 'select' }> =>
      option.type === 'select' && option.id === activeSelectId,
  );
  const isLegacyModeActive = hasLegacyModeControl && activeSelectId === legacyModeControlId;
  const summary = [
    ...model.configOptions
      .filter((option): option is Extract<SessionConfigOption, { type: 'select' }> =>
        option.type === 'select'
      )
      .map(selectedOptionName),
    ...(legacyMode ? [legacyMode.name] : []),
    ...model.configOptions
      .filter((option) => option.type === 'boolean' && option.currentValue)
      .map((option) => compactBooleanName(option.name)),
  ].join(' · ') || 'Agent settings';

  if (!hasLegacyModeControl && model.configOptions.length === 0) {
    return model.currentModeId
      ? (
        <div className="min-w-0" data-slot="config-controls">
          <Badge variant="ghost" className="max-w-full"><span className="truncate">{model.currentModeId}</span></Badge>
        </div>
      )
      : null;
  }

  return (
    <div className="min-w-0 max-w-full" data-slot="config-controls">
      <DropdownMenu
        onOpenChange={(open) => {
          if (!open) setActiveSelectId(null);
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              type="button"
              size="lg"
              variant="ghost"
              className="min-w-0 max-w-full justify-start rounded-full pointer-coarse:min-h-10"
              aria-label={`Composer settings: ${summary}`}
            />
          }
        >
          <span className="truncate">{summary}</span>
          <HugeiconsIcon
            data-icon="inline-end"
            icon={ArrowDown01Icon}
            strokeWidth={2}
          />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          side="top"
          sideOffset={6}
          className="w-64 max-w-[calc(100vw-1rem)]"
        >
          {isLegacyModeActive
            ? (
              <DropdownMenuGroup>
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => setActiveSelectId(null)}
                >
                  <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
                  Back
                </DropdownMenuItem>
                <DropdownMenuLabel>Mode</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={model.currentModeId}>
                  {model.availableModes.map((mode) => (
                    <DropdownMenuRadioItem
                      key={mode.id}
                      value={mode.id}
                      closeOnClick
                      onClick={() => actions.setMode(mode.id)}
                    >
                      {mode.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            )
            : activeSelect
            ? (
              <DropdownMenuGroup>
                <DropdownMenuItem
                  closeOnClick={false}
                  onClick={() => setActiveSelectId(null)}
                >
                  <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
                  Back
                </DropdownMenuItem>
                <DropdownMenuLabel>{activeSelect.name}</DropdownMenuLabel>
                <DropdownMenuRadioGroup value={activeSelect.currentValue}>
                  {selectOptions(activeSelect).map((choice) => (
                    <DropdownMenuRadioItem
                      key={choice.value}
                      value={choice.value}
                      closeOnClick
                      onClick={() =>
                        actions.setConfigOption(activeSelect.id, choice.value)
                      }
                    >
                      {choice.name}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            )
            : (
              <DropdownMenuGroup>
                {hasLegacyModeControl && (
                  <DropdownMenuItem
                    closeOnClick={false}
                    onClick={() => setActiveSelectId(legacyModeControlId)}
                  >
                    <span className="flex-1">Mode</span>
                    <span className="text-muted-foreground">
                      {legacyMode?.name ?? model.currentModeId}
                    </span>
                    <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} />
                  </DropdownMenuItem>
                )}
                {model.configOptions.map((option) => {
                  if (option.type === 'boolean') {
                    return (
                      <DropdownMenuCheckboxItem
                        key={option.id}
                        checked={option.currentValue}
                        closeOnClick={false}
                        onCheckedChange={(checked) =>
                          actions.setConfigOption(option.id, checked)
                        }
                      >
                        {option.name}
                      </DropdownMenuCheckboxItem>
                    );
                  }
                  return (
                    <DropdownMenuItem
                      key={option.id}
                      closeOnClick={false}
                      onClick={() => setActiveSelectId(option.id)}
                    >
                      <span className="flex-1">{option.name}</span>
                      <span className="text-muted-foreground">
                        {selectedOptionName(option)}
                      </span>
                      <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} />
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuGroup>
            )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

const composerRows = (text: string) => {
  const lineCount = text.split('\n').length;
  return lineCount === 1 ? 2 : Math.min(8, Math.max(3, lineCount));
};

function ContextUsage({ usage }: { usage: AcpTranscript['usage'] }) {
  if (!usage) return null;
  return (
    <Context cost={usage.cost} maxTokens={usage.size} usedTokens={usage.used}>
      <ContextTrigger />
      <ContextContent />
    </Context>
  );
}

const promptSummary = (prompt: QueuedPrompt) => {
  const files = prompt.attachments ?? [];
  const photos = files.filter((item) => 'data' in item).length;
  const documents = files.flatMap((item) => 'resource' in item ? [documentName(item.resource.uri)] : []);
  const attached = photos === 0 ? '' : photos === 1 ? '1 photo' : `${photos} photos`;
  return [prompt.text, attached, ...documents].filter(Boolean).join(' · ');
};

function QueuedPrompts({
  queued,
  paused = false,
  onRemove,
  onResume,
}: {
  queued: QueuedPrompt[];
  /** The Host's queue waits for someone to start it again. */
  paused?: boolean;
  onRemove?(id: string): void;
  onResume?(): void;
}) {
  if (queued.length === 0) return null;
  return (
    <ol aria-label="Queued messages" className="flex max-h-28 shrink flex-col gap-1 overflow-y-auto overscroll-contain" data-slot="queued-prompts">
      {paused && (
        <li className="flex min-w-0 items-center gap-2 py-0.5 pl-2.5 pr-1 text-xs text-muted-foreground">
          <span className="min-w-0 flex-1">The queue is paused. Sending a message starts it again.</span>
          {onResume && (
            <Button type="button" size="xs" variant="ghost" onClick={onResume}>
              Resume
            </Button>
          )}
        </li>
      )}
      {queued.map((prompt) => (
        <li key={prompt.id} className="flex min-w-0 items-center gap-2 rounded-md bg-muted/50 py-1 pl-2.5 pr-1 text-xs text-muted-foreground">
          <span className="shrink-0">{prompt.steering ? 'Steering' : 'Queued'}</span>
          <span className="min-w-0 flex-1 truncate text-foreground">{promptSummary(prompt)}</span>
          {prompt.origin && <span className="max-w-1/3 shrink-0 truncate" title={prompt.origin}>from {prompt.origin}</span>}
          {prompt.steering && <Spinner aria-hidden className="size-4" />}
          {onRemove && !prompt.steering && (
            <Button type="button" size="icon-sm" variant="ghost" className="pointer-coarse:size-9" aria-label={`Remove queued message: ${promptSummary(prompt)}`} onClick={() => onRemove(prompt.id)}>
              <HugeiconsIcon data-icon="inline-start" icon={Cancel01Icon} strokeWidth={2} />
            </Button>
          )}
        </li>
      ))}
    </ol>
  );
}

const sendLabel = (running: boolean, canSteer: boolean) =>
  !running ? 'Send message' : canSteer ? 'Steer the running turn' : 'Queue message';

function appendText(before: string, addition: string) {
  const gap = !before || !addition || before.endsWith('\n\n') ? '' : before.endsWith('\n') ? '\n' : '\n\n';
  return before + gap + addition;
}

function UnsentMessages({ messages, occupied, preparing, restore, discard }: {
  messages: UnsentMessage[];
  occupied: boolean;
  preparing: boolean;
  restore(message: UnsentMessage): void;
  discard(message: UnsentMessage): void;
}) {
  return (
    <ul aria-label="Unsent messages" aria-live="polite" className="max-h-28 shrink-0 space-y-1 overflow-y-auto overscroll-contain">
      {messages.map((message) => {
        const summary = [draftPrompt(message).trim().slice(0, 100), ...message.items.map((item) => item.name)].filter(Boolean).join(' · ');
        const until = new Date(message.expires).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
        return (
          <li key={message.id} className="flex items-center gap-1 rounded-lg bg-muted/60 py-1 pl-2.5 pr-1 text-xs">
            <div className="min-w-0 flex-1">
              <p className="truncate font-medium" title={summary}>Unsent · {summary}</p>
              <p className="truncate text-muted-foreground">Available until {until}</p>
            </div>
            <Button size="lg" variant="secondary" type="button" className="shrink-0 pointer-coarse:min-h-11"
              disabled={preparing} onClick={() => restore(message)} aria-description={summary}>
              {occupied ? 'Add to draft' : 'Restore'}
            </Button>
            <Button size="icon-lg" variant="ghost" type="button" className="shrink-0 pointer-coarse:size-11"
              aria-label="Discard unsent message" aria-description={summary} onClick={() => discard(message)}>
              <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

export type ComposerHandle = { insertText(text: string): void; cite(citation: Citation): void; attach(file: File): void };

export function Composer({
  title,
  ref,
  focused = true,
  files,
  model,
  actions,
  attached = true,
  queued,
  queuePaused,
  canSteer,
  canAttachImages,
  canAttachTextFiles = false,
  focusRequest,
  discardDraftOnUnmount,
  draftKey,
  onJump,
}: {
  title?: string;
  ref?: Ref<ComposerHandle>;
  focused?: boolean;
  files?: ComposerFiles;
  model: AcpTranscript;
  actions: ChatPaneActions;
  /** While the Host reconnects a thread, keep its draft editable and local. */
  attached?: boolean;
  queued: QueuedPrompt[];
  queuePaused: boolean;
  canSteer: boolean;
  canAttachImages: boolean;
  canAttachTextFiles?: boolean;
  focusRequest?: number;
  discardDraftOnUnmount?: boolean;
  draftKey?: string;
  onJump(citation: MessageCitation, unavailable: () => void): void;
}) {
  const fieldId = useId();
  const moveCaret = useRef<number>(undefined);
  const composerKey = draftKey ?? model.threadId;
  const [draft, setDraft] = useState<ComposerDraft>(
    () => composerDrafts.get(composerKey) ?? { revision: 0, text: '' },
  );
  const [editing, setEditing] = useState<string>();
  const review = useContext(Annotations);
  const [checking, setChecking] = useState(false);
  const [stale, setStale] = useState<{ draft: ComposerDraft; intent?: 'queue' }>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => { request.current?.abort(); }, [composerKey, attached]);
  const attachments = useComposerAttachments(composerKey, draft, canAttachImages, canAttachTextFiles);
  const draftRef = useRef(draft);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  // The Mac's Focus Composer (⌘L).
  useBlockCommand('composer.focus', () => textareaRef.current?.focus(), focused);
  const running = model.turn.status === 'running';
  const text = draft.text;
  useLayoutEffect(() => {
    const updateDraft = (nextDraft: ComposerDraft) => {
      draftRef.current = nextDraft;
      setDraft(nextDraft);
    };
    const stop = watchComposerDraft(composerKey, updateDraft);
    // A pairing or a pending send may have changed the draft while mounting.
    const current = composerDrafts.get(composerKey);
    if (current && current !== draftRef.current) updateDraft(current);
    return () => {
      stop();
      if (discardDraftOnUnmount) discardComposerDraft(composerKey);
    };
  }, [discardDraftOnUnmount, composerKey]);
  useEffect(() => {
    if (focusRequest === undefined || !focused) return;
    let frame: number | undefined;
    let received = false;
    const focus = () => {
      const textarea = textareaRef.current;
      if (received || !textarea || textarea.closest('[hidden]')) return;
      // A mobile sidebar's closing dialog still owns focus until it leaves.
      const overlay = [...document.querySelectorAll('[role="dialog"], [role="menu"]')].some((item) => item.getBoundingClientRect().height > 0);
      if (overlay) return;
      textarea.focus({ preventScroll: true });
      received = document.activeElement === textarea;
      if (received) observer.disconnect();
    };
    const observer = new MutationObserver(() => {
      if (received || frame !== undefined) return;
      frame = requestAnimationFrame(() => { frame = undefined; focus(); });
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-open', 'style'] });
    focus();
    return () => { observer.disconnect(); if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [focusRequest, focused]);
  const update = (changes: Partial<Pick<ComposerDraft, 'text' | 'citations'>>) => {
    const updated = { ...draftRef.current, ...changes, revision: draftRef.current.revision + 1 };
    writeComposerDraft(composerKey, updated);
    actions.setDraftText?.(composerKey, draftPrompt(updated));
  };
  const setText = (text: string) => update({ text });
  // Focus during the actual tap so WebKit brings up the keyboard. Move the caret
  // after React has put the new text in the field, including in a wrapped draft.
  const edit = (next: string, caret = next.length) => {
    moveCaret.current = caret;
    setText(next);
    textareaRef.current?.focus({ preventScroll: true });
  };
  useLayoutEffect(() => {
    const field = textareaRef.current;
    const caret = moveCaret.current;
    if (caret === undefined || !field) return;
    moveCaret.current = undefined;
    field.setSelectionRange(caret, caret);
    if (caret === text.length) field.scrollTop = field.scrollHeight;
  }, [draft]);
  useImperativeHandle(ref, () => ({
    attach(file) {
      attachments.add([file]);
      textareaRef.current?.focus({ preventScroll: true });
    },
    cite(citation) {
      update({ citations: [...(draftRef.current.citations ?? []), citation] });
      setEditing(citation.id);
    },
    insertText(addition) {
      edit(appendText(draftRef.current.text, addition));
    },
  }));
  const recover = (message: UnsentMessage, restore: boolean) => {
    const current = composerDrafts.get(composerKey);
    if (!current?.unsent?.includes(message)) return;
    const unsent = current.unsent.filter((other) => other !== message);
    if (!restore || Date.now() >= message.expires) {
      writeComposerDraft(composerKey, { ...current, unsent });
      return;
    }
    const selection = addUnsentFiles(current.selection?.items ?? [], message.items);
    if (selection.error) {
      writeComposerDraft(composerKey, { ...current, selection });
      return;
    }
    const text = appendText(current.text, message.text);
    moveCaret.current = text.length;
    const citations = message.citations ? [...(current.citations ?? []), ...message.citations] : current.citations;
    const recovered = { ...current, revision: current.revision + 1, text, citations, selection, unsent };
    writeComposerDraft(composerKey, recovered);
    actions.setDraftText?.(composerKey, draftPrompt(recovered));
    textareaRef.current?.focus({ preventScroll: true });
  };
  const suggestions = useComposerSuggestions(model.availableCommands, focused ? files : undefined, text, edit);
  const hints = [files && '@ paths', model.availableCommands.length > 0 && '/ commands'].filter(Boolean);
  const canQueue = running && canSteer && actions.canChooseQueue === true;
  const disabled = !!actions.native?.busy || checking || !attached || attachments.preparing || attachments.blocked || (!text.trim() && !draft.citations?.some(({ comment }) => comment.trim()) && !attachments.ready.length);
  const submit = async (intent?: 'queue', keepQuotes = false) => {
    if (disabled || (intent && !canQueue) || draftRef.current !== draft) return;
    const quotes = draft.citations?.filter((citation): citation is ReviewCitation => !!citation.review);
    if (!keepQuotes && quotes?.length) {
      request.current?.abort();
      const check = new AbortController();
      request.current = check;
      setChecking(true);
      const current = await review?.current(quotes).catch(() => false);
      if (request.current === check) setChecking(false);
      if (check.signal.aborted || draftRef.current !== draft) return;
      if (!current) { setStale({ draft, intent }); return; }
    }
    setStale(undefined);
    const prompt = actions.native ? draftPrompt(draft) : draftPrompt(draft).trim();
    setEditing(undefined);
    const filesToSend = attachments.ready.length ? attachments.ready : undefined;
    const restore = submitComposerDraft(composerKey, draftRef.current);
    if (
      // A software keyboard goes away once the message is sent, at any width.
      softKeyboard() ||
      window.matchMedia?.('(max-width: 767px)').matches
    ) {
      textareaRef.current?.blur();
    }
    try {
      const sending = intent ? actions.send(prompt, filesToSend, intent)
        : filesToSend ? actions.send(prompt, filesToSend) : actions.send(prompt);
      actions.setDraftText?.(composerKey, '');
      await sending;
    } catch {
      const restored = restore();
      if (restored) actions.setDraftText?.(composerKey, draftPrompt(restored));
    }
  };

  const native = actions.native;
  // Native Threads queue on Enter. Steering an existing turn is explicit.
  const primary = native ? (running ? 'Queue' : 'Send') : sendLabel(running, canSteer);
  // Match MessageScrollerViewport's scrollbar gutter even on systems with permanent scrollbars.
  return (
    <div className="flex max-h-full min-h-0 w-full flex-col overflow-y-auto overscroll-contain scrollbar-thin scrollbar-gutter-stable">
      <div data-slot="composer" className="mx-auto flex min-h-0 w-full max-w-4xl flex-col gap-1.5 px-3 pt-2 pb-[max(0.75rem,env(safe-area-inset-bottom))] sm:px-5">
        <QueuedPrompts
          queued={queued}
          paused={queuePaused}
          onRemove={attached ? actions.removeQueued : undefined}
          onResume={attached && actions.resumeQueue ? () => void actions.resumeQueue?.() : undefined}
        />
        {!!draft.unsent?.length && <UnsentMessages messages={draft.unsent} occupied={!!text || !!draft.citations?.length || !!attachments.items.length}
          preparing={attachments.preparing} restore={(message) => recover(message, true)} discard={(message) => recover(message, false)} />}
        {suggestions.suggestions}
        {checking && <p role="status" className="px-3 py-1 text-xs text-muted-foreground">Checking quoted lines…</p>}
        {stale?.draft === draft && <div role="alert" className="mx-1 rounded-xl border bg-card p-3 text-sm">
          A quoted source changed or is unavailable. Your original lines are still in this draft.
          <div className="mt-2 flex flex-wrap justify-end gap-1">
            <Button variant="outline" size="sm" type="button" onClick={() => setStale(undefined)}>Keep editing</Button>
            <Button size="sm" type="button" disabled={disabled || (!!stale.intent && !canQueue)}
              onClick={() => void submit(stale.intent, true)}>{stale.intent ? 'Queue saved quotes' : 'Send saved quotes'}</Button>
          </div>
        </div>}
        {attachments.error && (
          <Alert variant="destructive" className="shrink-0">
            <AlertDescription>{attachments.error}</AlertDescription>
            {!attachments.blocked && (
              <AlertAction>
                <Button type="button" size="icon-sm" variant="ghost" aria-label={canAttachTextFiles ? 'Dismiss attachment error' : 'Dismiss photo error'} onClick={attachments.dismiss}>
                  <HugeiconsIcon data-icon="inline-start" icon={Cancel01Icon} strokeWidth={2} />
                </Button>
              </AlertAction>
            )}
          </Alert>
        )}
        <PromptInput
          aria-label={title ? `Message composer for ${title}` : "Message composer"}
          className="relative shrink-0 rounded-4xl border bg-composer-background shadow-sm transition-colors focus-within:border-ring/55 motion-reduce:transition-none"
          onDragOver={attachments.onDragOver}
          onDragLeave={attachments.onDragLeave}
          onDrop={attachments.onDrop}
          onSubmit={(event) => {
            event.preventDefault();
            void submit(native && canQueue ? 'queue' : undefined);
          }}
        >
          {!!draft.citations?.length && (
            <ul aria-label="Citations" className="mx-2.5 mt-2.5 max-h-[min(17rem,30dvh)] space-y-1 overflow-y-auto overscroll-contain">
              {draft.citations.map((citation) => (
                <CitationEditor key={citation.id} citation={citation} editing={editing === citation.id}
                  jump={(unavailable) => {
                    if (!citation.review) onJump(citation, unavailable);
                    else if (review) review.jump(citation);
                    else unavailable();
                  }}
                  edit={() => setEditing(citation.id)}
                  remove={() => {
                    update({ citations: draftRef.current.citations?.filter((item) => item.id !== citation.id) });
                    if (editing === citation.id) setEditing(undefined);
                    if (!editing || editing === citation.id) textareaRef.current?.focus({ preventScroll: true });
                  }}
                  change={(comment) => update({ citations: draftRef.current.citations?.map((item) =>
                    item.id === citation.id ? { ...item, comment } : item) })}
                  done={() => {
                    setEditing(undefined);
                    textareaRef.current?.focus({ preventScroll: true });
                  }} />
              ))}
            </ul>
          )}
          <ComposerAttachments items={attachments.items} remove={attachments.remove} />
          <FieldGroup className="gap-0">
            <PromptInputBody>
              <Field className="gap-0">
                <FieldLabel className="sr-only" htmlFor={fieldId}>Message agent</FieldLabel>
                {/* WebKit can give even an empty textarea a horizontal scrollbar at
                    fractional page zoom. Wrap long paths and keep scrolling vertical. */}
                <PromptInputTextarea
                  ref={textareaRef}
                  id={fieldId}
                  aria-label={native ? 'Message Thread' : 'Message agent'}
                  wrap="soft"
                  className="block min-h-[calc(2lh+1rem)] max-h-[min(calc(8lh+1rem),calc(var(--app-height)*0.3))] min-w-0 resize-none overflow-x-hidden overflow-y-auto overscroll-contain px-3.5 pt-3 pb-1 text-sm/relaxed wrap-anywhere md:text-sm/relaxed"
                  placeholder={hints.length ? `Message agent — ${hints.join(', ')}` : 'Message agent'}
                  rows={composerRows(text)}
                  variant="frameless"
                  value={text}
                  onPaste={attachments.onPaste}
                  {...suggestions.input}
                  aria-describedby={[suggestions.input['aria-describedby'], !attached && `${fieldId}-draft-only`].filter(Boolean).join(' ') || undefined}
                  onKeyDown={(event) => {
                    if (canQueue && event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey) {
                      event.preventDefault();
                      void submit('queue');
                    } else {
                      suggestions.input.onKeyDown(event);
                    }
                  }}
                  onChange={(event) => {
                    suggestions.changed(event.currentTarget);
                    setText(event.target.value);
                  }}
                />
              </Field>
            </PromptInputBody>
            <PromptInputFooter data-slot="composer-controls" className="flex min-h-8 flex-wrap items-end gap-2 gap-y-1 px-2 pb-2">
              <PromptInputTools className="min-w-0 grow basis-20 empty:hidden">
                <AttachmentPicker images={canAttachImages} documents={canAttachTextFiles} add={attachments.add} />
                {native ? native.status : attached
                  ? <ConfigControls model={model} actions={actions} />
                  : <span id={`${fieldId}-draft-only`} className="truncate text-xs text-muted-foreground">Draft only · Waiting for thread</span>}
              </PromptInputTools>
              <div className="ml-auto flex max-w-full shrink-0 flex-wrap items-center justify-end gap-1.5" data-slot="composer-actions">
                <ContextUsage usage={model.usage} />
                {running && (
                  <Button size="icon-lg" type="button" disabled={!attached || native?.busy} aria-label="Stop the turn" title="Stop the turn"
                    className="rounded-full pointer-coarse:size-10" onClick={() => void actions.cancelTurn()} variant="secondary">
                    <HugeiconsIcon data-icon="inline-start" data-symbol="stop" icon={StopIcon} strokeWidth={2} />
                  </Button>
                )}
                {native && canQueue && (
                  <Button size="lg" type="button" variant="outline" className="rounded-full pointer-coarse:min-h-10"
                    disabled={disabled} onClick={() => void submit()}>Steer</Button>
                )}
                {!native && canQueue && (
                  <Button size="lg" type="button" variant="outline" className="rounded-full pointer-coarse:min-h-10"
                    disabled={disabled} aria-label="Queue after this turn" aria-keyshortcuts="Meta+Enter Control+Enter"
                    title={`Queue after this turn (${keysLabel('Mod+Enter')})`} onClick={() => void submit('queue')}>
                    <HugeiconsIcon data-icon="inline-start" icon={PlayListAddIcon} strokeWidth={2} />
                    <span className="hidden @xs/field-group:inline">Queue</span>
                  </Button>
                )}
                <Button
                  size={running ? 'lg' : 'icon-lg'}
                  type="submit"
                  aria-label={primary}
                  title={attached ? primary : 'Wait for this thread to connect'}
                  className="rounded-full pointer-coarse:min-h-10 pointer-coarse:min-w-10"
                  disabled={disabled}
                  variant={disabled ? 'secondary' : 'default'}
                >
                  <HugeiconsIcon data-icon="inline-start" data-symbol="paper-plane" icon={SendIcon} strokeWidth={2} />
                  {running && <span className="hidden @xs/field-group:inline">{canSteer && !native ? 'Steer' : 'Queue'}</span>}
                </Button>
              </div>
            </PromptInputFooter>
          </FieldGroup>
          {attachments.dragging && (
            <div className="pointer-events-none absolute inset-0 grid place-items-center rounded-[inherit] border border-dashed border-primary bg-popover/95 p-2 text-center text-sm font-medium">
              {attachments.dropLabel}
            </div>
          )}
        </PromptInput>
      </div>
    </div>
  );
}
