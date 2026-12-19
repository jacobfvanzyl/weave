import type { Entry, State } from '@/host/native-threads';
import { createTranscript, type TranscriptToolCall, type TranscriptVisual } from './acp-transcript';
import type { ContentBlock, Diff } from './transcript-types';

export type Material = { attachments?: ContentBlock[]; diff?: Diff & { type: 'diff' }; unavailable?: boolean };

function toolKind(tool: string): TranscriptToolCall['toolKind'] {
  switch (tool) {
    case 'weave_read': case 'weave_list': case 'weave_stat': return 'read';
    case 'weave_edit': case 'weave_patch': case 'weave_restore': return 'edit';
    case 'weave_delete': return 'delete';
    case 'weave_rename': return 'move';
    case 'weave_search': case 'weave_glob': return 'search';
    case 'weave_exec': case 'weave_shell': case 'weave_terminal': return 'execute';
    default: return 'other';
  }
}

// A pure presentation of one native cursor stream, including the paired
// AG-UI messages. Never infer turn ownership or replay from row positions.
export function transcript(id: string, entries: Entry[], material: ReadonlyMap<number, Material>) {
  const model = createTranscript(id);
  const tools = new Map<string, TranscriptToolCall>();
  const visuals = new Map<string, TranscriptVisual>();
  const prompts = new Map<string, string>();
  for (const { cursor, item, message } of entries) {
    const key = 'pi-' + cursor.entryId;
    const extra = material.get(cursor.entryId);
    const text = typeof message?.content === 'string' ? message.content : undefined;
    const add = (role: 'user' | 'assistant', body: string, steer = false, attachments?: ContentBlock[]) => {
      const content: ContentBlock[] = body ? [{ type: 'text', text: body }] : [];
      if (attachments) content.push(...attachments);
      model.entries.push({ kind: 'message', id: key, messageId: message?.id ?? key, role, optimistic: false,
        steer, pinned: item.kind === 'question' || item.kind === 'toolEnded', chunks: [{ kind: 'message', content }] });
    };
    const mark = (title: string, severity: 'info' | 'warning' | 'error' = 'info', processId?: string) =>
      model.entries.push({ kind: 'diagnostic', id: key, severity, title, processId });
    switch (item.kind) {
      case 'input':
      case 'steer':
        if (item.kind === 'input') prompts.set(item.turnId, key);
        add('user', text ?? item.text, item.kind === 'steer', extra?.attachments ??
          item.attachments?.map(a => ({ type: 'text', text: 'Attachment · ' + a.name })));
        break;
      case 'assistant': add('assistant', text ?? item.text); break;
      case 'question': add('assistant', text ?? item.question); break;
      case 'answer': {
        if (item.answer.kind === 'text') add('user', text ?? item.answer.text, true);
        else {
          const tool = tools.get(item.requestId);
          if (tool && !item.answer.allow) tool.status = 'failed';
          mark(item.answer.allow ? 'Allowed' : 'Denied');
        }
        break;
      }
      case 'toolProposed': {
        const tool: TranscriptToolCall = { id: key, kind: 'tool', toolCallId: item.callId, name: item.tool,
          title: item.summary, toolKind: toolKind(item.tool), content: [], locations: [], status: 'pending' };
        tools.set(item.callId, tool);
        if (item.approvalId) tools.set(item.approvalId, tool);
        model.entries.push(tool);
        break;
      }
      case 'toolStarted': {
        const tool = tools.get(item.callId);
        if (tool) tool.status = 'in_progress';
        if (item.processId) mark('Command', 'info', item.processId);
        break;
      }
      case 'toolEnded': {
        const tool = tools.get(item.callId);
        if (tool) {
          tool.status = item.outcome === 'succeeded' ? 'completed' : 'failed';
          if (extra?.diff) tool.content.push(extra.diff);
          if (item.edit) tool.locations.push({ path: item.edit });
        }
        if (item.outcome !== 'succeeded') {
          mark(item.outcome === 'unknown' ? 'Outcome unknown. Check the target before retrying.'
            : (tool?.name ?? 'Operation') + (item.outcome === 'cancelled' ? ' cancelled' : ' failed'), 'warning');
          break;
        }
        if (item.visual) {
          const row = visuals.get(item.visual.handle);
          if (row) row.revisions.push(item.visual);
          else {
            const visual: TranscriptVisual = { kind: 'visual', id: key, revisions: [item.visual] };
            visuals.set(item.visual.handle, visual);
            model.entries.push(visual);
          }
          break;
        }
        const alt = item.content.filter(part => part.kind === 'text').map(part => part.text).join('\n');
        if (item.media || alt) add('assistant', alt, false, extra?.attachments);
        else if (item.edit && extra?.unavailable) mark('Reported edit unavailable · ' + item.edit, 'warning');
        break;
      }
      case 'turnEnded': {
        const prompt = prompts.get(item.turnId);
        if (prompt) model.turnEnds[prompt] = { end: item.outcome.kind === 'completed' ? 'finished'
          : item.outcome.kind === 'cancelled' ? 'stopped' : 'failed' };
        if (item.outcome.kind === 'failed') mark(item.outcome.message, 'error');
        if (item.outcome.kind === 'cancelled') mark('Turn cancelled', 'warning');
        for (const tool of tools.values()) if (tool.status === 'pending' || tool.status === 'in_progress') tool.status = 'failed';
        tools.clear();
        break;
      }
    }
  }
  return model;
}

// Streaming text is replaced at the next state barrier. Keep previous
// entries referentially stable so playing media and open Visuals stay put.
export function liveTranscript(model: ReturnType<typeof transcript>, state?: State) {
  const { active, partial } = state ?? {};
  const status = active ? 'running' as const : 'idle' as const;
  const view = { ...model, turn: { status } };
  if (active && partial) view.entries = [...model.entries, {
    id: 'live-' + active, kind: 'message', role: 'assistant', optimistic: false,
    chunks: [{ kind: 'message', content: [{ type: 'text', text: partial }] }],
  }];
  return view;
}
