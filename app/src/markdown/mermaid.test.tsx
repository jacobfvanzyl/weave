import userEvent from '@testing-library/user-event';
import { platform } from '@/app/platform';
import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MessageResponse } from '@/components/ai-elements/message';
import { inertSvg } from './mermaid';

const mermaid = vi.hoisted(() => ({ initialize: vi.fn(), render: vi.fn() }));
vi.mock('mermaid', () => ({ default: mermaid }));

/** What Mermaid's sanitizing can let through, as `strict` does images in labels. */
const DRAWN = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" id="d">
  <a xlink:href="https://attacker.example/click"><g class="node"><text>Host</text></g></a>
  <path fill="url(https://attacker.example/fill)"><set attributeName="fill" to="url(https://attacker.example/set)" /></path>
  <image href="data:image/svg+xml;base64,AA=="></image>
  <image href="https://attacker.example/p.png"></image>
  <image href="data:image/png;base64,AA=="></image>
  <use href="https://attacker.example/s.svg#x"></use><use href="#arrow"></use>
  <foreignObject><div>html</div></foreignObject>
  <rect onclick="alert(1)" style="fill: url('https://attacker.example/r')"></rect>
  <style>@import "https://attacker.example/colors"; .node{fill:url(https://attacker.example/f.svg)} .edge{marker-end:url(#arrow)}</style>
</svg>`;

describe('inertSvg', () => {
  it('keeps a diagram from running, fetching or navigating', () => {
    const svg = inertSvg(DRAWN);
    expect(svg).toContain('<text>Host</text>');
    expect(svg).not.toContain('attacker.example');
    expect(svg).not.toMatch(/<a[\s>]|foreignObject|onclick/i);
    expect(svg).toContain('data:image/png;base64,AA==');
    expect(svg).not.toMatch(/<set|@import|data:image\/svg/i);
    expect(svg).toContain('href="#arrow"');
    expect(svg).toContain('url(#arrow)');
  });
});

describe('Mermaid in agent text', () => {
  beforeEach(() => {
    vi.stubGlobal('IntersectionObserver', class {
      constructor(private readonly callback: IntersectionObserverCallback) {}
      observe(target: Element) {
        this.callback([{ isIntersecting: true, target } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    mermaid.render.mockReset();
  });

  it('draws with settings a diagram cannot change, and shows only the inert drawing', async () => {
    mermaid.render.mockResolvedValue({ svg: DRAWN });
    const { container } = render(<MessageResponse>{'```mermaid\nflowchart LR\n  A[Host] --> B\n```'}</MessageResponse>);
    // The pan and zoom controls have SVG icons before the diagram loads.
    const chart = await screen.findByRole('img', { name: 'Mermaid chart' }, { timeout: 4000 });
    await waitFor(() => expect(chart.querySelector('svg#d')).toBeInTheDocument());
    expect(chart.querySelector('a')).not.toBeInTheDocument();
    expect(container.innerHTML).not.toContain('attacker.example');
    expect(mermaid.render).toHaveBeenCalledWith(expect.any(String), 'flowchart LR\n  A[Host] --> B\n');
    const settings = mermaid.initialize.mock.calls[0][0];
    expect(settings).toMatchObject({ securityLevel: 'strict', htmlLabels: false, flowchart: { htmlLabels: false }, theme: 'base' });
    expect(settings.secure).toEqual(expect.arrayContaining(['securityLevel', 'htmlLabels', 'theme', 'themeVariables', 'themeCSS', 'fontFamily']));
    expect(screen.queryByRole('button', { name: /download/i })).not.toBeInTheDocument();
  });

  it('switches from the drawing to exact source, copies both formats and keeps fullscreen available', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(platform(), 'writeClipboard').mockResolvedValue();
    mermaid.render.mockResolvedValue({ svg: DRAWN });
    const source = 'flowchart LR\n  A[Host] --> B';
    render(<MessageResponse>{'```mermaid\n' + source + '\n```'}</MessageResponse>);
    const image = await screen.findByRole('img', { name: 'Mermaid chart' });
    const svg = await screen.findByRole('button', { name: 'Copy diagram as SVG' });
    await waitFor(() => expect(svg).toBeEnabled());
    expect(image.innerHTML).toContain('Host');
    await user.click(svg);
    expect(write.mock.calls[0][0]).toContain('<text>Host</text>');
    expect(write.mock.calls[0][0]).not.toMatch(/attacker.example|onclick|foreignObject/);
    const toggle = screen.getByRole('button', { name: 'Diagram source' });
    await user.click(toggle);
    expect(image).not.toBeVisible();
    expect(screen.getByLabelText('Mermaid source')).toHaveTextContent('A[Host] --> B');
    await user.click(screen.getByRole('button', { name: 'Copy diagram source' }));
    expect(write).toHaveBeenLastCalledWith(source);
    await user.click(toggle);
    expect(image).toBeVisible();
    expect(screen.getByRole('button', { name: /fullscreen/i })).toBeEnabled();
    expect(mermaid.render).toHaveBeenCalledTimes(1);
  });

  it('shows the source of a diagram Mermaid cannot draw', async () => {
    mermaid.render.mockRejectedValue(new Error('Parse error on line 2'));
    const { container } = render(<MessageResponse>{'```mermaid\nflowchart LR\n  A[Unclosed --> B\n```'}</MessageResponse>);
    await waitFor(() => expect(screen.getByText("Mermaid couldn't draw this diagram.")).toBeInTheDocument());
    expect(container.querySelector('[data-slot="mermaid-source"] pre')).toHaveTextContent('A[Unclosed --> B');
  });
});
