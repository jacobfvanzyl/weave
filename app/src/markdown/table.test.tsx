import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { platform } from '@/app/platform';
import { MessageResponse } from '@/components/ai-elements/message';

const table = '| Client | Check | Seconds |\n| :-- | :--: | --: |\n'
  + '| **Mac** | `a \\| b` | 8.2 |\n| "iPad", 2 | Wait<br>for &lt;me&gt; | 3 |\n| Offline |';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('copying a reply table', () => {
  it('copies just this table as authored and gives feedback on a denied retry', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValueOnce().mockRejectedValueOnce(Error('Denied'));
    render(<MessageResponse>{'Before\n\n| Other |\n| --- |\n| ignored |\n\n' + table + '\n\nAfter'}</MessageResponse>);
    const button = screen.getAllByRole('button', { name: 'Copy table' })[1];
    button.focus();
    await user.keyboard('{Enter}');
    await user.click(await screen.findByRole('menuitem', { name: 'Copy as Markdown' }));
    expect(write).toHaveBeenCalledWith(table);
    expect(await screen.findByText('Copied Markdown')).toBeInTheDocument();
    await user.click(button);
    await user.click(await screen.findByRole('menuitem', { name: 'Copy as Markdown' }));
    expect(await screen.findByText('Couldn’t copy')).toBeInTheDocument();
    expect(screen.queryByText('Copied Markdown')).not.toBeInTheDocument();
    expect(within(screen.getAllByRole('table')[1]).getByText('Offline')).toBeInTheDocument();
  });

  it.each([
    ['Copy as CSV', 'Client,Check,Seconds\r\nMac,a | b,8.2\r\n"""iPad"", 2","Wait\nfor <me>",3\r\nOffline,,'],
    ['Copy for spreadsheet', 'Client\tCheck\tSeconds\nMac\ta | b\t8.2\n"""iPad"", 2"\t"Wait\nfor <me>"\t3\nOffline\t\t'],
  ])('keeps cells, embedded breaks, quotes and missing values on %s', async (label, expected) => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    render(<MessageResponse>{table}</MessageResponse>);
    await user.click(screen.getByRole('button', { name: 'Copy table' }));
    await user.click(await screen.findByRole('menuitem', { name: label }));
    expect(write).toHaveBeenCalledWith(expected);
  });

  it('pastes formula-looking agent text as literal spreadsheet cells while keeping signed numbers numeric', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    render(<MessageResponse>{'| Example | Value |\n| --- | --- |\n| =1+2 | -9.25 |\n| +SUM(B2) | +15 |'}</MessageResponse>);
    await user.click(screen.getByRole('button', { name: 'Copy table' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy for spreadsheet' }));
    expect(write).toHaveBeenCalledWith("Example\tValue\n'=1+2\t-9.25\n'+SUM(B2)\t+15");
  });

  it('aligns chat columns across scripts, embedded breaks and backticks for plain and rich paste', async () => {
    const user = userEvent.setup();
    class Item { constructor(readonly formats: Record<string, Blob>) {} }
    vi.stubGlobal('ClipboardItem', Item);
    const write = vi.spyOn(navigator.clipboard, 'write').mockResolvedValue(undefined);
    render(<MessageResponse>{'| City | Q1 |\n| --- | ---: |\n| 東京 | 123 |\n| Mac | 9<br>4 |\n| ``` | &lt;5 |'}</MessageResponse>);
    await user.click(screen.getByRole('button', { name: 'Copy table' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy for chat apps' }));
    const [item] = write.mock.calls[0][0] as unknown as Item[];
    const text = 'City   Q1\n----  ---\n東京  123\nMac     9\n        4\n```    <5';
    expect(await item.formats['text/plain'].text()).toBe('````\n' + text + '\n````');
    expect(await item.formats['text/html'].text()).toBe('<pre>' + text.replace('<', '&lt;') + '</pre>');
  });

  it('offers both rich and source text when the clipboard can accept HTML', async () => {
    const user = userEvent.setup();
    class Item { constructor(readonly formats: Record<string, Blob>) {} }
    vi.stubGlobal('ClipboardItem', Item);
    const write = vi.spyOn(navigator.clipboard, 'write').mockResolvedValue(undefined);
    render(<MessageResponse>{table}</MessageResponse>);
    await user.click(screen.getByRole('button', { name: 'Copy table' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy as HTML' }));
    expect(write).toHaveBeenCalledTimes(1);
    const [item] = write.mock.calls[0][0] as unknown as Item[];
    const html = await item.formats['text/html'].text();
    expect(html).toContain('<strong>Mac</strong>');
    expect(await item.formats['text/plain'].text()).toBe(html);
  });

  it('copies safe HTML with semantics and alignment and strips application controls and destinations', async () => {
    const user = userEvent.setup();
    vi.stubGlobal('ClipboardItem', undefined);
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    render(<MessageResponse>{table + '\n| [docs](https://example.test/) | $x^2$ | 2 |'}</MessageResponse>);
    await user.click(screen.getByRole('button', { name: 'Copy table' }));
    await user.click(await screen.findByRole('menuitem', { name: 'Copy as HTML' }));
    const markup = write.mock.calls[0][0];
    expect(markup).toMatch(/^<table><thead><tr><th/);
    expect(markup).toContain('<strong>Mac</strong>');
    expect(markup).toContain('<code>a | b</code>');
    expect(markup).toContain('align="center">Wait<br>for &lt;me&gt;');
    expect(markup).toContain('docs');
    expect(markup).toContain('x^2');
    expect(markup).not.toMatch(/(?:class=|style=|button|href|https:|aria-|data-|<svg|Copy)/);
  });
});
