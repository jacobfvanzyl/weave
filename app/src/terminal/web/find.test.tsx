import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCommand } from '@/app/commands';
import { BlockCommands, useBlockCommands } from '@/app/block-commands';
import { Ghostty, screenText, type TerminalCore } from './core';
import { findInTerminal } from './find';
import { useTerminalFind } from './terminal-find';
import { TerminalView } from './view';

const wasm = resolve(process.cwd(), 'src/terminal/web/generated/weave-terminal.wasm');
const bytes = (text: string) => new TextEncoder().encode(text);
const load = () => Ghostty.load(readFileSync(wasm));
const history = Array.from({ length: 17 }, (_, i) => `line ${i} ${i % 4 === 0 ? 'result' : 'other'}`).join('\r\n');

describe.skipIf(!existsSync(wasm))('Find in a terminal replica', () => {
  let core: TerminalCore;
  const setup = async (text: string, columns = 20, rows = 4) => {
    core = (await load()).terminal({ columns, rows }, { width: 8, height: 16 })!;
    core.write(bytes(text));
  };
  afterEach(() => core?.close());

  it('starts at the newest result, scans every page once and leaves a miss at the reading position', async () => {
    await setup(history);
    expect(findInTerminal(core, 'ReSuLt')).toMatchObject({ count: 5, position: 4 });
    expect(core.frame()!.scroll.offset).toBe(13);
    expect(findInTerminal(core, 'result', 0)).toEqual({
      count: 5, position: 0, match: { start: 7, end: 13 }, barBelow: true,
    });
    expect(screenText(core.frame()!)[0]).toBe('line 0 result');
    expect(findInTerminal(core, 'result', 4, false).count).toBe(5);
    expect(core.frame()!.scroll.offset).toBe(0);
    expect(findInTerminal(core, 'result', 2).position).toBe(2);
    const previous = screenText(core.frame()!);
    expect(previous).toContain('line 8 result');
    expect(findInTerminal(core, 'no such word').count).toBe(0);
    expect(findInTerminal(core, '').match).toBeUndefined();
    expect(screenText(core.frame()!)).toEqual(previous);
  });

  it('maps UTF-16 to cells across page wraps, clusters and wide characters and respects real line endings', async () => {
    await setup('head\r\n12345678ab日本é🙂Z\r\nlast\r\nend', 10, 2);
    expect(findInTerminal(core, 'AB日本é🙂')).toMatchObject({
      count: 1, match: { start: 18, end: 27 },
    });
    expect(findInTerminal(core, '日本')).toMatchObject({ count: 1, match: { start: 20, end: 24 } });
    expect(findInTerminal(core, 'Zlast').count).toBe(0);
  });

  it('treats the query literally and excludes concealed cells and the inactive screen', async () => {
    await setup('visible [x] [x]\r\n\x1b[8mconcealed\x1b[0m');
    expect(findInTerminal(core, '[x]').count).toBe(2);
    expect(findInTerminal(core, 'concealed').count).toBe(0);
    core.write(bytes('\x1b[?1049h\x1b[Heditor'));
    expect(core.frame()!.alternate).toBe(true);
    expect(findInTerminal(core, 'visible').count).toBe(0);
    expect(findInTerminal(core, 'editor').count).toBe(1);
    core.write(bytes('\x1b[?1049l'));
    expect(findInTerminal(core, 'visible').count).toBe(1);
  });

  it('preserves the user’s existing selection and counts dense repeated output without a result limit', async () => {
    await setup('x'.repeat(20_000), 100, 8);
    const at = (x: number) => ({ x, y: 0, px: x * 8 + 1, py: 1 });
    core.select('press', at(0), { ms: 1000 });
    core.select('drag', at(5), { ms: 1050 });
    core.select('release', at(5), { ms: 1100 });
    const before = core.selection();
    expect(before).toBeTruthy();
    expect(findInTerminal(core, 'xxx')).toMatchObject({ count: 6_666, position: 6_665 });
    expect(core.selection()).toBe(before);
  });
});

function Search({ view, focused }: { view?: TerminalView; focused: boolean }) {
  return useTerminalFind(view, focused);
}

function Rail() {
  const find = useBlockCommands()['thread.find'];
  return find && <button onClick={find}>Find</button>;
}

describe.skipIf(!existsSync(wasm))('the terminal Find bar', () => {
  const cleanup: (() => void)[] = [];
  afterEach(() => cleanup.splice(0).forEach((dispose) => dispose()));
  const setup = async () => {
    const host = document.createElement('div');
    document.body.append(host);
    const input = vi.fn();
    const fit = vi.fn();
    const view = new TerminalView(host, await load(), {
      fontSize: 13, family: 'monospace', input, fit, open: vi.fn(),
    });
    view.restore({ kind: 'vt', size: { cols: 20, rows: 4 }, bytes: bytes(history) });
    cleanup.push(() => { view.dispose(); host.remove(); });
    return { view, input, fit, field: host.querySelector('textarea')! };
  };

  it('navigates, refreshes after output, returns the keyboard and sends no bytes or resize to the program', async () => {
    const { view, input, fit, field } = await setup();
    render(<Search view={view} focused />);
    view.focus();
    act(() => { expect(runCommand('thread.find')).toBe(true); });
    const search = screen.getByRole('textbox', { name: 'Find in terminal' });
    expect(search).toHaveFocus();
    fireEvent.change(search, { target: { value: 'result' } });
    await screen.findByText('5 of 5');
    fireEvent.keyDown(search, { key: 'Enter' });
    expect(view.text()[0]).toBe('line 0 result');
    expect(screen.getByText('1 of 5')).toBeInTheDocument();
    fireEvent.keyDown(search, { key: 'Enter', shiftKey: true });
    expect(view.text().at(-1)).toBe('line 16 result');
    fireEvent.click(screen.getByRole('button', { name: 'Next match' }));
    act(() => view.write(bytes('\r\nextra result')));
    await waitFor(() => expect(screen.getByText('1 of 6')).toBeInTheDocument());
    expect(view.text()[0]).toBe('line 0 result');
    fireEvent.keyDown(search, { key: 'Escape' });
    expect(screen.queryByRole('search')).not.toBeInTheDocument();
    expect(field).toHaveFocus();
    expect(input).not.toHaveBeenCalled();
    expect(fit).not.toHaveBeenCalled();
    view.press('Enter');
    expect(input).toHaveBeenCalledWith(bytes('\r'));
    expect(view.text().at(-1)).toBe('extra result');
  });

  it('offers Find once each terminal is ready and keeps its rail independent of keyboard focus', async () => {
    const left = await setup();
    const right = await setup();
    const pair = (ready: boolean) => <>
      <section aria-label="left"><BlockCommands><Rail /><Search view={left.view} focused /></BlockCommands></section>
      <section aria-label="right"><BlockCommands><Rail /><Search view={ready ? right.view : undefined} focused={false} /></BlockCommands></section>
    </>;
    const { rerender } = render(pair(false));
    const first = within(screen.getByRole('region', { name: 'left' }));
    const second = within(screen.getByRole('region', { name: 'right' }));
    expect(second.queryByRole('button', { name: 'Find' })).toBeNull();
    rerender(pair(true));
    fireEvent.click(second.getByRole('button', { name: 'Find' }));
    expect(second.getByRole('search', { name: 'Find in terminal' })).toBeInTheDocument();
    expect(first.queryByRole('search')).toBeNull();
    act(() => { expect(runCommand('thread.find')).toBe(true); });
    expect(first.getByRole('textbox', { name: 'Find in terminal' })).toHaveFocus();
  });
});
