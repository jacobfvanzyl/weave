// Extracting a one-line preview from an agent's thought chunks (WVE-268).
//
// | Convention | Used by |
// | --- | --- |
// | Latest `**Heading**` line names the current reasoning step | codex-acp reasoning summaries |
// | Fallback: first non-empty trimmed line, stripped of Markdown heading/list markers | claude-agent-acp, gemini-cli, generic ACP |
import type { TranscriptMessage } from '../acp-transcript';

const MAX_PREVIEW = 120;

/** The latest `**Heading**` line in `thought`, matching `tui/src/conventions.rs` (`thought_heading`). */
export function thoughtHeading(thought: string): string | undefined {
  const lines = thought.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index].trim();
    if (!trimmed.startsWith('**')) continue;
    const end = trimmed.indexOf('**', 2);
    if (end === -1) continue;
    const heading = trimmed.slice(2, end).trim();
    if (heading.length > 0) return heading;
  }
  return undefined;
}

const cleanLine = (line: string): string => line
  .trim()
  .replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+\.\s+|>\s+)+/, '')
  .replaceAll('**', '')
  .replaceAll('`', '')
  .trim();

const truncate = (text: string): string =>
  text.length > MAX_PREVIEW ? `${text.slice(0, MAX_PREVIEW - 1).trimEnd()}…` : text;

/** All plain text from a message's thought chunks. */
export function thoughtText(message: TranscriptMessage): string {
  return message.chunks
    .filter(({ kind }) => kind === 'thought')
    .flatMap(({ content }) => content)
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('\n');
}

/**
 * One-line summary of a thought message: prefers the latest `**Heading**` line, falling back to
 * the first non-empty line of the thought.
 */
export function summarizeThought(message: TranscriptMessage): string | undefined {
  const text = thoughtText(message);
  if (!text.trim()) return undefined;
  const heading = thoughtHeading(text);
  if (heading) return truncate(heading);
  for (const line of text.split(/\r?\n/)) {
    const cleaned = cleanLine(line);
    if (cleaned.length > 0) return truncate(cleaned);
  }
  return undefined;
}
