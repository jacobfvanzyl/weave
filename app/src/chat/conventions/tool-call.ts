// What the app reads from ACP tool calls beyond the wire schema, in one place (WVE-268).
//
// ACP defines a tool call's `toolKind`, human-readable `title`, `locations`, `content`, and
// free-form `rawInput`/`rawOutput`. Adapters follow conventions in `rawInput` and `title` wording;
// this module is the only place the app relies on them, matching `tui/src/conventions.rs`.
// None is required (ADR 0018): when no convention matches, the app falls back cleanly to ACP's
// `toolKind` and `title`.
//
// | Convention | Used by |
// | --- | --- |
// | `rawInput.command` (string, or argv where `[shell, "-lc", script]` unwraps to `script`) | codex-acp, claude-agent-acp, gemini-cli |
// | `rawInput.file_path` / `rawInput.path` | claude-agent-acp, codex-acp, gemini-cli |
// | `rawInput.pattern` / `rawInput.glob` (+ optional `path`) | claude-agent-acp (Grep, Glob), gemini-cli |
// | `rawInput.url` / `rawInput.query` | claude-agent-acp (WebFetch, WebSearch), gemini-cli |
// | titles opening with their verb (`Read a.rs`, `Fetch url`, `Find \`*.rs\``) | claude-agent-acp, fake-agent |
import type { ToolKind } from '@/host/protocol';
import type { TranscriptToolCall } from '../acp-transcript';

export type ToolCategory =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'fetch'
  | 'think'
  | 'switch_mode'
  | 'other';

const KNOWN_CATEGORIES = new Set<ToolCategory>([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'fetch',
  'think',
  'switch_mode',
  'other',
]);

/** Structured fields extracted from a tool call's `rawInput`, where it follows a known convention. */
export type ToolInput = {
  command?: string;
  path?: string;
  pattern?: string;
  url?: string;
  query?: string;
};

/** Canonical view model for rendering any ACP tool call in a trace row or live activity line. */
export type NormalizedToolCall = {
  category: ToolCategory;
  /** Short action verb ("Run", "Read", "Edit", "Search", "Fetch", ...), omitted when `label` already stands alone. */
  verb?: string;
  /** Primary display text: unwrapped command, path, search pattern, URL, or cleaned ACP title. */
  label: string;
  /** Secondary context beside `label` (for example, a search's directory path). */
  detail?: string;
  /** Whether `label` is code/command text and should render in `--font-mono`. */
  monospace: boolean;
  /** Extracted command string, when present. */
  command?: string;
  /** Unmodified ACP title fallback. */
  rawTitle: string;
  failed: boolean;
  active: boolean;
  /** Whether expanding the row shows locations, content blocks, diffs, or terminal output. */
  hasDetails: boolean;
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const nonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

const singleLine = (text: string): string => text.replace(/\s*\r?\n\s*/g, ' ').trim();

/**
 * Unwrap a command from `rawInput.command` (string or argv) or `rawInput.cmd`.
 * Shell wrappers like `["/bin/zsh", "-lc", "cargo test"]` unwrap to their script (`"cargo test"`).
 */
function extractCommand(raw: Record<string, unknown>): string | undefined {
  const value = raw.command ?? raw.cmd;
  const direct = nonEmptyString(value);
  if (direct) return direct;
  if (Array.isArray(value)) {
    const parts = value.filter((part): part is string => typeof part === 'string');
    if (parts.length === 0) return undefined;
    if (parts.length === 3) {
      const [shell, flag, script] = parts;
      if (shell.endsWith('sh') && flag.startsWith('-') && flag.includes('c')) {
        return nonEmptyString(script);
      }
    }
    return nonEmptyString(parts.join(' '));
  }
  return undefined;
}

/** Extract conventional fields from an ACP tool call's free-form `rawInput`. */
export function extractToolInput(raw: unknown): ToolInput {
  const object = asRecord(raw);
  if (!object) return {};
  const command = extractCommand(object);
  const path = nonEmptyString(object.file_path)
    ?? nonEmptyString(object.path)
    ?? nonEmptyString(object.filePath)
    ?? nonEmptyString(object.target_file);
  const pattern = nonEmptyString(object.pattern) ?? nonEmptyString(object.glob);
  const url = nonEmptyString(object.url);
  const query = nonEmptyString(object.query);
  return {
    ...(command ? { command } : {}),
    ...(path ? { path } : {}),
    ...(pattern ? { pattern } : {}),
    ...(url ? { url } : {}),
    ...(query ? { query } : {}),
  };
}

/**
 * Strip a matching leading verb (case-insensitive, followed by whitespace) and inline code backticks
 * from `title`. Reports whether a verb matched so callers know whether to supply a canonical verb.
 */
export function titleWithoutVerb(title: string, verbs: readonly string[]): { text: string; stripped: boolean } {
  const trimmed = title.trim();
  for (const verb of verbs) {
    if (trimmed.length > verb.length && trimmed.slice(0, verb.length).toLowerCase() === verb.toLowerCase() && trimmed[verb.length] === ' ') {
      const rest = trimmed.slice(verb.length).trimStart().replaceAll('`', '');
      if (rest.length > 0) return { text: rest, stripped: true };
    }
  }
  return { text: trimmed.replaceAll('`', ''), stripped: false };
}

const categoryOf = (kind: ToolKind): ToolCategory =>
  KNOWN_CATEGORIES.has(kind as ToolCategory) ? (kind as ToolCategory) : 'other';

const firstDiffPath = (tool: TranscriptToolCall): string | undefined => {
  for (const item of tool.content) {
    if (item.type === 'diff' && item.path.trim().length > 0) return item.path.trim();
  }
  return undefined;
};

const firstLocationPath = (tool: TranscriptToolCall): string | undefined => {
  for (const location of tool.locations) {
    if (location.path.trim().length > 0) return location.path.trim();
  }
  return undefined;
};

type LabelResolution = {
  verb?: string;
  label: string;
  detail?: string;
  monospace?: boolean;
};

type ToolRule = (tool: TranscriptToolCall, input: ToolInput) => LabelResolution | undefined;

const fallbackTitle = (tool: TranscriptToolCall) =>
  singleLine(tool.title) || tool.name?.trim() || 'Tool call';

const RULES: Partial<Record<ToolCategory, ToolRule>> = {
  execute: (tool, input) => {
    if (input.command) return { verb: 'Run', label: singleLine(input.command), monospace: true };
    const { text, stripped } = titleWithoutVerb(tool.title, ['run', 'execute', 'exec', 'bash', 'shell']);
    if (stripped) return { verb: 'Run', label: singleLine(text), monospace: true };
    return undefined;
  },
  read: (tool, input) => {
    const path = input.path ?? firstLocationPath(tool);
    if (path) return { verb: 'Read', label: path };
    const { text, stripped } = titleWithoutVerb(tool.title, ['read', 'view', 'open']);
    if (stripped) return { verb: 'Read', label: singleLine(text) };
    return undefined;
  },
  edit: (tool, input) => {
    const path = input.path ?? firstDiffPath(tool) ?? firstLocationPath(tool);
    if (path) return { verb: 'Edit', label: path };
    const { text, stripped } = titleWithoutVerb(tool.title, ['edit', 'write', 'update', 'patch', 'modify']);
    if (stripped) return { verb: 'Edit', label: singleLine(text) };
    return undefined;
  },
  delete: (tool, input) => {
    const path = input.path ?? firstLocationPath(tool);
    if (path) return { verb: 'Delete', label: path };
    const { text, stripped } = titleWithoutVerb(tool.title, ['delete', 'remove']);
    if (stripped) return { verb: 'Delete', label: singleLine(text) };
    return undefined;
  },
  move: (tool, input) => {
    const path = input.path ?? firstLocationPath(tool);
    if (path) return { verb: 'Move', label: path };
    const { text, stripped } = titleWithoutVerb(tool.title, ['move', 'rename']);
    if (stripped) return { verb: 'Move', label: singleLine(text) };
    return undefined;
  },
  search: (tool, input) => {
    if (input.pattern) {
      return { verb: 'Search', label: singleLine(input.pattern), detail: input.path ? `in ${input.path}` : undefined };
    }
    if (input.query) return { verb: 'Search', label: singleLine(input.query) };
    const { text, stripped } = titleWithoutVerb(tool.title, ['search for', 'search', 'grep', 'glob', 'find']);
    if (stripped) return { verb: 'Search', label: singleLine(text) };
    return undefined;
  },
  fetch: (tool, input) => {
    if (input.url) return { verb: 'Fetch', label: input.url };
    if (input.query) return { verb: 'Search', label: singleLine(input.query) };
    const { text, stripped } = titleWithoutVerb(tool.title, ['web fetch', 'fetch', 'web search', 'search']);
    if (stripped) return { verb: 'Fetch', label: singleLine(text) };
    return undefined;
  },
  think: (tool) => {
    const { text, stripped } = titleWithoutVerb(tool.title, ['think']);
    if (stripped) return { verb: 'Think', label: singleLine(text) };
    return undefined;
  },
  switch_mode: (tool) => {
    const { text, stripped } = titleWithoutVerb(tool.title, ['switch mode', 'mode']);
    if (stripped) return { verb: 'Mode', label: singleLine(text) };
    return undefined;
  },
};

const normalizedCache = new WeakMap<TranscriptToolCall, NormalizedToolCall>();

/**
 * Normalize an ACP tool call into a canonical display model. Cached per `TranscriptToolCall`
 * object identity so memoized timeline projections stay fast and referentially stable.
 */
export function normalizeToolCall(tool: TranscriptToolCall): NormalizedToolCall {
  const cached = normalizedCache.get(tool);
  if (cached) return cached;
  const category = categoryOf(tool.toolKind);
  const input = extractToolInput(tool.rawInput);
  const resolved = RULES[category]?.(tool, input);
  const rawTitle = fallbackTitle(tool);
  const hasDetails = tool.locations.length > 0
    || tool.content.some((item) => item.type !== 'session');
  const result: NormalizedToolCall = {
    category,
    verb: resolved?.verb,
    label: resolved?.label || rawTitle,
    ...(resolved?.detail ? { detail: resolved.detail } : {}),
    monospace: Boolean(resolved?.monospace),
    ...(input.command ? { command: input.command } : {}),
    rawTitle,
    failed: tool.status === 'failed',
    active: tool.status === 'pending' || tool.status === 'in_progress',
    hasDetails,
  };
  normalizedCache.set(tool, result);
  return result;
}

/** Plain-text single-line description of a normalized tool call (for live previews and labels). */
export function toolCallSummaryText(normalized: NormalizedToolCall): string {
  const main = normalized.verb ? `${normalized.verb} ${normalized.label}` : normalized.label;
  return normalized.detail ? `${main} ${normalized.detail}` : main;
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/** Summarize a set of tool calls by ACP category: "2 commands, 1 edit, 1 read". */
export function summarizeToolCounts(tools: readonly TranscriptToolCall[]): string | undefined {
  if (tools.length === 0) return undefined;
  const of = (...kinds: ToolCategory[]) => tools.filter(({ toolKind }) => kinds.includes(categoryOf(toolKind))).length;
  const groups = [
    [of('execute'), 'command', 'commands'],
    [of('edit', 'delete', 'move'), 'edit', 'edits'],
    [of('read'), 'read', 'reads'],
    [of('search'), 'search', 'searches'],
    [of('fetch'), 'fetch', 'fetches'],
  ] as const;
  const named = groups.reduce((sum, [count]) => sum + count, 0);
  const others = tools.length - named;
  if (named === 0) return counted(tools.length, 'tool call', 'tool calls');
  return [
    ...groups.filter(([count]) => count > 0).map(([count, one, many]) => counted(count, one, many)),
    ...(others > 0 ? [`${others} other`] : []),
  ].join(', ');
}
