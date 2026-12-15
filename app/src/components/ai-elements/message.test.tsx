import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { MessageResponse } from './message';

describe('MessageResponse', () => {
  it('draws a table as part of the text, with no frame or buttons, keeping its columns\' alignment', () => {
    render(<MessageResponse>{'| Measured step | Time |\n| --- | ---: |\n| V2 database migration | 2 min 17 sec |'}</MessageResponse>);
    const table = screen.getByRole('table');
    expect(screen.getAllByRole('columnheader').map((cell) => cell.textContent)).toEqual(['Measured step', 'Time']);
    expect(screen.getByRole('cell', { name: '2 min 17 sec' })).toHaveStyle({ textAlign: 'right' });
    expect(table.closest('[data-streamdown="table-wrapper"]')?.querySelector('button')).toBeNull();
    expect(table.querySelector('thead')).not.toHaveClass('bg-muted/80');
  });

  it('aligns paragraphs and lists by their writing direction and isolates paths from RTL punctuation', () => {
    render(<MessageResponse>{'Read.\n\nافتح `src/app.ts:42` ثم أعد المحاولة.\n\n- בדיקת קובץ `main.rs`\n- עוד בדיקה'}</MessageResponse>);
    expect(screen.getByText('Read.').closest('[dir]')).toHaveAttribute('dir', 'ltr');
    const path = screen.getByText('src/app.ts:42');
    expect(path.closest('p')?.closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(screen.getByRole('list').closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(path).toHaveAttribute('dir', 'ltr');
  });

  it('bolds Chinese and Japanese phrases ending in punctuation, but leaves escaped text and code alone', () => {
    const { container } = render(<MessageResponse>{'**已返回总部工作。**下一步。 **確認。**次。\n\n`**示例。**之后` \\*\\*原样。\\*\\*'}</MessageResponse>);
    expect([...container.querySelectorAll('strong')].map((element) => element.textContent)).toEqual(['已返回总部工作。', '確認。']);
    expect(screen.getByText('**示例。**之后')).toBeInTheDocument();
    expect(container).toHaveTextContent('**原样。**');
  });

  it('wraps at word boundaries unless an unbroken token would overflow', () => {
    const { container } = render(
      <MessageResponse>A normal user message with readable word boundaries.</MessageResponse>,
    );
    const response = container.firstElementChild;

    expect(response).toHaveClass('[overflow-wrap:break-word]');
    expect(response).not.toHaveClass('[overflow-wrap:anywhere]');
  });

  it('renders streaming markdown and repairs an incomplete code fence', () => {
    const { container, rerender } = render(
      <MessageResponse mode="streaming">{'A **split'}</MessageResponse>,
    );

    rerender(
      <MessageResponse mode="streaming">
        {'A **split message**\n\n```ts\nconst answer = 42;'}
      </MessageResponse>,
    );

    expect(screen.getByText('split message')).toBeInTheDocument();
    expect(screen.getByText('const answer = 42;')).toBeInTheDocument();
    expect(container.querySelector('code')).toHaveTextContent('const answer = 42;');
  });

  it('sanitizes unsafe markup while preserving safe links and long content', () => {
    const longWord = 'a'.repeat(512);
    const { container } = render(
      <MessageResponse>
        {`${longWord}\n\n[safe](https://example.com)\n\n[unsafe](javascript:alert(1))\n\n<script>window.bad = true</script>`}
      </MessageResponse>,
    );

    expect(screen.getByText(longWord)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'safe' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'unsafe' })).not.toBeInTheDocument();
    expect(screen.getByText(/unsafe/)).toHaveAttribute('title', expect.stringContaining('Blocked URL'));
    expect(container.querySelector('script')).not.toBeInTheDocument();
  });

  it('shows raw HTML from an agent as text, never as markup', () => {
    const { container } = render(<MessageResponse>{'Use <b>bold</b> and <img src=x onerror=alert(1)> here.'}</MessageResponse>);
    expect(container.querySelector('b')).not.toBeInTheDocument();
    expect(container.querySelector('img')).not.toBeInTheDocument();
    expect(container).toHaveTextContent('Use <b>bold</b> and <img src=x onerror=alert(1)> here.');
  });

  it('never loads an image an agent names: it becomes a link that asks before opening', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      const { container } = render(
        <MessageResponse>{'![chart](https://attacker.example/p.png?d=secret) and ![][logo]\n\n[logo]: https://cdn.example/logo.png'}</MessageResponse>,
      );
      expect(container.querySelector('img')).not.toBeInTheDocument();
      expect(document.head.querySelector('link[rel="preload"]')).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Image' })).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: 'Image: chart' }));
      expect(screen.getByRole('alertdialog', { name: 'Open a link to attacker.example?' })).toHaveTextContent('https://attacker.example/p.png?d=secret');
      expect(open).not.toHaveBeenCalled();
    } finally {
      open.mockRestore();
    }
  });

  it('resolves duplicate headings in the same reply after streaming and keeps focus out of other Blocks', async () => {
    const user = userEvent.setup();
    const start = '[retry](#result-1) [invalid](#%zz)\n\n## **Result**\n\n';
    const done = start + '## Result';
    const pane = (live: boolean) => <>
      <MessageResponse>{done}</MessageResponse>
      <section aria-label="Second"><MessageResponse isAnimating={live}>{live ? start : done}</MessageResponse></section>
    </>;
    const { rerender } = render(pane(true));
    rerender(pane(false));
    const second = within(screen.getByRole('region', { name: 'Second' }));
    const link = second.getByRole('link', { name: 'retry' });
    const target = second.getAllByRole('heading', { name: 'Result' })[1];
    await user.click(link);
    expect(target).toHaveFocus();
    expect(link).toHaveAttribute('href', '#' + target.id);
    expect(new Set(screen.getAllByRole('heading').map((heading) => heading.id)).size).toBe(4);
    await user.click(second.getByRole('link', { name: 'invalid' }));
    expect(window.location.hash).toBe('');
  });

  it('keeps repeated note references and their return links local to each reply', async () => {
    const user = userEvent.setup();
    const text = 'One[^a] and two[^a].\n\n[^a]: Proof';
    render(<><MessageResponse>{text}</MessageResponse>
      <section aria-label="Later"><MessageResponse>{text}</MessageResponse></section></>);
    const later = within(screen.getByRole('region', { name: 'Later' }));
    const second = later.getAllByRole('link', { name: '1' })[1];
    await user.click(second);
    const note = later.getByRole('listitem');
    expect(note).toHaveFocus();
    expect(document.getElementById(note.id)).toBe(note);
    await user.click(later.getAllByRole('link', { name: /Back to reference/ })[1]);
    expect(second).toHaveFocus();
    expect(document.getElementById(second.id)).toBe(second);
  });

  it('scrolls to a footnote and back within the message, without asking to open a link', async () => {
    const user = userEvent.setup();
    const scrolled: string[] = [];
    const scrollIntoView = vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
      scrolled.push(this.id);
    });
    try {
      render(<MessageResponse>{'A claim.[^1]\n\n[^1]: The source.'}</MessageResponse>);
      await user.click(screen.getByRole('link', { name: '1' }));
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      await user.click(screen.getByRole('link', { name: /Back to reference/ }));
      expect(scrolled).toEqual([expect.stringMatching(/-user-content-fn-1$/), expect.stringMatching(/-user-content-fnref-1$/)]);
    } finally {
      scrollIntoView.mockRestore();
    }
  });

  it('marks a code fence still arriving only while the message streams', () => {
    const { container, rerender } = render(<MessageResponse isAnimating>{'```ts\nconst answer = 42;'}</MessageResponse>);
    expect(container.querySelector('[data-incomplete]')).toBeInTheDocument();
    rerender(<MessageResponse isAnimating={false}>{'```ts\nconst answer = 42;\n```'}</MessageResponse>);
    expect(container.querySelector('[data-incomplete]')).not.toBeInTheDocument();
  });

  it('typesets math in every delimiter and leaves money and shell variables as text', () => {
    const { container } = render(
      <MessageResponse>
        {'Inline $e^{i\\pi}$ and \\(a^2\\); it costs $5 and $10, and $HOME is home.\n\n\\[\n\\sum_k k\n\\]\n\n$$\nx^2\n$$\n\n```math\n\\int x\n```'}
      </MessageResponse>,
    );
    expect(container.querySelectorAll('.katex-display')).toHaveLength(3);
    expect(container.querySelectorAll('.katex')).toHaveLength(5);
    expect(container).toHaveTextContent('it costs $5 and $10, and $HOME is home.');
  });

  it('shows TeX that KaTeX cannot typeset as its source, and never follows its links', () => {
    const { container } = render(<MessageResponse>{'Bad $\\notacommand{x}$ and $\\href{https://example.com}{x}$.'}</MessageResponse>);
    expect(container).toHaveTextContent('\\notacommand');
    expect(container).toHaveTextContent('\\href');
    expect(container.querySelector('a')).not.toBeInTheDocument();
  });

  it('highlights code in the app\'s Catppuccin palette', async () => {
    const { container } = render(<MessageResponse>{'```ts\nconst answer: number = 42;\n```'}</MessageResponse>);
    await waitFor(() => expect(container.querySelector('[style*="--shiki-dark: #CBA6F7"]')).toHaveTextContent('const'));
  });

  it('opens a link only once the person confirms it, naming its host and the whole URL', async () => {
    const user = userEvent.setup();
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    try {
      render(<MessageResponse>{'See [the docs](https://docs.example.com/guide?ref=agent).'}</MessageResponse>);
      await user.click(screen.getByRole('button', { name: 'the docs' }));
      expect(screen.getByRole('alertdialog', { name: 'Open a link to docs.example.com?' })).toHaveTextContent('https://docs.example.com/guide?ref=agent');
      expect(screen.getByRole('button', { name: "Don't open" })).toHaveFocus();
      await user.click(screen.getByRole('button', { name: "Don't open" }));
      expect(open).not.toHaveBeenCalled();
      await user.click(screen.getByRole('button', { name: 'the docs' }));
      await user.click(screen.getByRole('button', { name: 'Open' }));
      expect(open).toHaveBeenCalledWith('https://docs.example.com/guide?ref=agent', '_blank', expect.anything());
    } finally {
      open.mockRestore();
    }
  });
});
