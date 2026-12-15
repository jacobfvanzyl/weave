import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { appearance, applyAppearance } from '@/app/appearance';
import { SettingsDialog } from '@/components/settings-dialog';
import { platform } from '@/app/platform';
import { MessageResponse } from '@/components/ai-elements/message';

afterEach(() => vi.restoreAllMocks());

describe('code in a reply', () => {
  it('uses the saved appearance preference on open replies while preserving local overrides', async () => {
    const user = userEvent.setup();
    const text = '```ts one.ts\nconst first = 1;\n```\n\n```ts two.ts\nconst next = 2;\n```';
    const view = render(<MessageResponse>{text}</MessageResponse>);
    const wraps = () => screen.getAllByRole('button', { name: 'Wrap lines' });
    await user.click(wraps()[0]);
    await user.click(wraps()[0]);
    const settings = render(<SettingsDialog open onOpenChange={() => {}} />);
    const defaultWrap = screen.getByRole('checkbox', { name: /Wrap code in replies/ });
    expect(defaultWrap).toBeChecked();
    await user.click(defaultWrap);
    settings.unmount();
    expect(wraps().map((button) => button.getAttribute('aria-pressed'))).toEqual(['true', 'false']);
    view.unmount();
    applyAppearance(appearance());
    const reopened = render(<MessageResponse>{text}</MessageResponse>);
    expect(wraps().map((button) => button.getAttribute('aria-pressed'))).toEqual(['false', 'false']);
    reopened.unmount();
    localStorage.removeItem('weave.appearance');
    applyAppearance(appearance());
  });

  it('shows the supplied filename, wraps locally and copies indentation and trailing whitespace exactly', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const code = '\tconst ready = true;  \n\n  // done\n';
    render(<MessageResponse>{'```ts title="state view.ts"\n' + code + '\n```\n\n~~~sh build.sh\nmake\n~~~'}</MessageResponse>);
    const first = within(screen.getByRole('group', { name: 'state view.ts' }));
    const second = within(screen.getByRole('group', { name: 'build.sh' }));
    const wrap = first.getByRole('button', { name: 'Wrap lines', pressed: true });
    await user.click(wrap);
    expect(wrap).toHaveAttribute('aria-pressed', 'false');
    expect(second.getByRole('button', { name: 'Wrap lines' })).toHaveAttribute('aria-pressed', 'true');
    await user.click(first.getByRole('button', { name: 'Copy code' }));
    expect(write).toHaveBeenCalledWith(code);
    expect(await first.findByText('Copied')).toBeVisible();
    expect(second.queryByText('Copied')).not.toBeInTheDocument();
  });

  it('keeps a stopped Markdown fence as exact source until its own closing delimiter arrives', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    const source = '# In progress\n\n```md\nNested\n```';
    render(<MessageResponse>{'````markdown\n' + source}</MessageResponse>);
    expect(screen.queryByRole('button', { name: 'Preview Markdown' })).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Copy code' }));
    expect(write).toHaveBeenCalledWith(source);
  });

  it('offers a local preview only after a Markdown fence closes, keeps its source, and bounds nested previews', async () => {
    const user = userEvent.setup();
    const code = '---\ntitle: Check\n---\n# Results\n\n**Two** passed.\n\n![example](https://invalid.example/test)\n\n<script>test</script>\n\n```md\n# Nested\n```';
    const start = '~~~~markdown filename=report.md\n' + code;
    const { container, rerender } = render(<MessageResponse isAnimating>{start}</MessageResponse>);
    expect(screen.queryByRole('button', { name: 'Preview Markdown' })).toBeNull();
    rerender(<MessageResponse>{start + '\n~~~~'}</MessageResponse>);
    const preview = screen.getByRole('button', { name: 'Preview Markdown' });
    await user.click(preview);
    expect(preview).toHaveAttribute('aria-pressed', 'true');
    const document = screen.getByRole('region', { name: 'Markdown preview' });
    expect(within(document).getByRole('heading', { name: 'Results' })).toBeVisible();
    expect(document.querySelector('strong')).toHaveTextContent('Two');
    expect(within(document).getByText('Document metadata')).toBeInTheDocument();
    expect(document.querySelector('img,iframe,script')).toBeNull();
    expect(container.querySelector('pre')).toHaveTextContent('**Two** passed.');
    expect(screen.getAllByRole('button', { name: 'Preview Markdown' })).toHaveLength(1);
    await user.click(preview);
    expect(screen.queryByRole('region', { name: 'Markdown preview' })).toBeNull();
  });
});
