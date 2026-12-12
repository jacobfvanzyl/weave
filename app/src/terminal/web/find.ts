// Find reads the replica, never the stream or the program. A frame's views cannot be kept
// across calls, so scan one screen at a time before returning to the chosen viewport.
import { FIND_LIMIT, findPattern } from '@/lib/find';
import { CELL, CELL_WORDS, type TerminalCore } from './core';

/** Absolute cell positions in the scrollback, ending just past the last matching cell. */
export type TerminalMatch = { start: number; end: number };
export type TerminalResult = { count: number; position: number; barBelow: boolean };
export const noMatches: TerminalResult = { count: 0, position: -1, barBelow: false };

/**
 * Count all occurrences and keep only the requested one (initially the newest). Memory is
 * bounded by one physical row and a query-length suffix, even for a single giant wrapped line.
 * This is synchronous so neither a write nor a draw can interleave with scrolling the replica.
 */
export function findInTerminal(
  core: TerminalCore, query: string, position = Infinity, reveal = true,
): TerminalResult & { match?: TerminalMatch } {
  if (!query || query.length > FIND_LIMIT || core.closed) return noMatches;
  const first = core.frame();
  if (!first) return noMatches;
  const { columns, rows, alternate, scroll } = first;
  const total = alternate ? rows : Math.max(rows, scroll.total);
  const origin = alternate ? 0 : scroll.offset;
  const pattern = findPattern(query);
  let frame = first;
  let offset = origin;
  let count = 0;
  let start = 0;
  let end = 0;
  let line = '';
  // One entry per UTF-16 code unit. A cluster can span several, a wide glyph spans two cells.
  let cells: number[] = [];
  for (let row = 0; row < total; row += 1) {
    if (row < offset || row >= offset + rows) {
      const next = Math.min(row, total - rows);
      core.scroll(next - offset);
      offset = next;
      const page = core.frame();
      if (!page || page.scroll.offset !== next) {
        core.scroll(origin - (page?.scroll.offset ?? offset));
        return noMatches;
      }
      frame = page;
    }
    const y = row - offset;
    for (let x = 0; x < columns; x += 1) {
      const index = y * columns + x;
      const flags = frame.cells[index * CELL_WORDS + 3] ?? 0;
      if (flags & CELL.spacer) continue;
      // Concealed cells never enter the search string. A field can't match across a newline.
      const text = flags & CELL.invisible ? '\n' : frame.text(index) || ' ';
      line += text;
      for (let i = 0; i < text.length; i += 1) cells.push(row * columns + x);
    }
    let through = 0;
    for (const found of line.matchAll(pattern)) {
      through = found.index + found[0].length;
      if (count <= position) {
        start = cells[found.index];
        end = cells[through] ?? (row + 1) * columns;
      }
      count += 1;
    }
    // A soft wrap continues the line. Discard anything already matched to avoid overlaps.
    const keep = frame.wrapped[y] ? Math.max(through, line.length - query.length + 1) : line.length;
    line = line.slice(keep);
    cells = cells.slice(keep);
  }

  const row = Math.floor(start / columns);
  const visible = row >= origin && end <= (origin + rows) * columns;
  const target = count && reveal && !visible
    ? Math.max(0, Math.min(total - rows, row - Math.floor(rows / 2)))
    : origin;
  if (target !== offset) core.scroll(target - offset);
  if (!count) return noMatches;
  return {
    count,
    position: Math.min(position, count - 1),
    match: { start, end },
    barBelow: row - target < Math.min(4, rows / 2),
  };
}
