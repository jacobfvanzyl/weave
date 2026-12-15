import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { platform } from '@/app/platform';
import { MessageResponse } from '@/components/ai-elements/message';

afterEach(() => vi.restoreAllMocks());

describe('file references in replies', () => {
  it('distinguishes like names within one reply, shows ranges and copies the untouched destination or path', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const first = 'See [app.ts](/demo/client/src/app.ts:17:2).';
    const second = '\n\nThen [app.ts](/demo/server/src/app.ts#L38-L41), [the overview](./docs/overview.md).';
    const { rerender } = render(<MessageResponse isAnimating>{first}</MessageResponse>);
    const reference = (name: string) => screen.getByRole('button', { name });
    expect(reference('app.ts:17:2')).toHaveAttribute('title', '/demo/client/src/app.ts:17:2');
    rerender(<MessageResponse>{first + second}</MessageResponse>);
    expect(reference('client/src/app.ts:17:2')).toBeVisible();
    expect(reference('the overview')).toHaveAttribute('title', './docs/overview.md');
    const file = reference('server/src/app.ts:38–41');
    file.focus();
    await user.keyboard('{Enter}');
    const dialog = within(screen.getByRole('dialog', { name: 'File reference' }));
    expect(dialog.getByText('/demo/server/src/app.ts#L38-L41')).toHaveAttribute('dir', 'ltr');
    await user.click(dialog.getByRole('button', { name: 'Copy destination' }));
    expect(write).toHaveBeenLastCalledWith('/demo/server/src/app.ts#L38-L41');
    await user.click(dialog.getByRole('button', { name: 'Copy path' }));
    expect(write).toHaveBeenLastCalledWith('/demo/server/src/app.ts');
    expect(dialog.queryByRole('button', { name: 'Open' })).toBeNull();
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(file).toHaveFocus();
  });

  it('recognizes conservative inline paths, file URLs and Windows paths while leaving commands and websites alone', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const text = [
      '`src/lib/parser.ts` and `test.ts:9` and `Makefile:1`.',
      '[Café.ts](file:///repo/Caf%C3%A9.ts#L3) and [file.rs](C:/src/file.rs:9).',
      '[manual][doc] and [`lib/entry.ts`](https://example.com) and [bad](./%Q.ts).',
      '[doc]: <../my docs/notes (v2).md>',
      '`git diff src/a.ts` `example.com/index.html` `localhost:3000` `v1.0.0:17` `main.ts` `src/lib`',
    ].join('\n\n');
    const { container } = render(<MessageResponse>{text}</MessageResponse>);
    expect([...container.querySelectorAll('button[data-destination]')].map((el) => el.getAttribute('data-destination'))).toEqual([
      'src/lib/parser.ts', 'test.ts:9', 'Makefile:1', 'file:///repo/Caf%C3%A9.ts#L3', 'C:/src/file.rs:9', '../my docs/notes (v2).md',
    ]);
    expect(container.querySelector('button button')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Café.ts:3' }));
    await user.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(write).toHaveBeenLastCalledWith('/repo/Café.ts');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'lib/entry.ts' }));
    expect(screen.getByRole('alertdialog', { name: 'Open a link to example.com?' })).toBeVisible();
  });
});
