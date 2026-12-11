// Typography and font tokens (WVE-267): Geist Variable for the app shell and thread prose,
// JetBrains Mono Nerd Font for `--font-mono` (code, diffs, Host-run terminals) and Terminal Blocks,
// and shadcn `base-mira`'s standard Tailwind type scale throughout.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { createAcpShowcaseTranscript, createFinishedTurnsTranscript, createMarkdownShowcaseTranscript } from '@/chat/acp-showcase';
import { ChatPane, type ChatPaneActions } from '@/chat/chat-pane';
import { MessageResponse } from '@/components/ai-elements/message';
import { cn } from '@/lib/utils';

const SOURCE = join(process.cwd(), 'src');

/**
 * Files with deliberate non-scale font sizes: a Bot's avatar sizes its emoji to the avatar circle,
 * and shadcn `base-mira` uses `text-[0.625rem]` on micro badges, `size="xs"` buttons, menu
 * shortcuts and message headers/footers.
 */
const EXEMPT_ARBITRARY = new Set(['components/bots/bot-avatar.tsx']);

/** Removed WVE-235 custom role utilities and off-scale arbitrary sizes outside `base-mira`'s 0.625rem. */
const DISALLOWED = [
  /(?<![\w-])(?:[\w[\]=-]+:)*text-(?:body|meta|heading-[123])(?![\w-])/,
  /(?<![\w-])(?:[\w[\]=-]+:)*text-\[(?!0\.625rem\])[\d.]+(?:px|rem|em)\]/,
];

const sources = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const path = join(directory, entry.name);
  if (entry.isDirectory()) return entry.name === 'generated' || entry.name === 'test' ? [] : sources(path);
  return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
});

const actions = (): ChatPaneActions => ({
  send: vi.fn(),
  removeQueued: vi.fn(),
  cancelTurn: vi.fn(),
  respondToPermission: vi.fn(),
  respondToElicitation: vi.fn(),
  setMode: vi.fn(),
  setConfigOption: vi.fn(),
});

/** A transcript on screen with every fold open, as far as opening one shows another. */
const shown = (model: Parameters<typeof ChatPane>[0]['model']) => {
  const view = render(<ChatPane model={model} actions={actions()} />);
  for (let round = 0; round < 6; round++) {
    const closed = [...view.container.querySelectorAll<HTMLElement>('[aria-expanded="false"]')];
    if (closed.length === 0) break;
    closed.forEach((element) => fireEvent.click(element));
  }
  return view.container;
};

const nearestTextClass = (element: Element | null): string | undefined => {
  for (let at = element; at; at = at.parentElement) {
    const found = [...at.classList].find((name) => /^text-(?:xs|sm|base|lg|xl|\[0\.625rem\])(?:\/|$)/.test(name));
    if (found) return found;
  }
  return undefined;
};

describe('shadcn base-mira typography and fonts', () => {
  it('bundles Geist for sans/heading, keeps JetBrains Mono for mono, and leaves Tailwind text sizes intact', () => {
    const css = readFileSync(join(SOURCE, 'styles.css'), 'utf8');
    expect(css).toContain('@import "@fontsource-variable/geist";');
    expect(css).not.toMatch(/--text-\*:\s*initial;/);
    expect(css).toMatch(/--font-sans:\s*"Geist Variable"/);
    expect(css).toMatch(/--font-heading:\s*var\(--font-sans\)/);
    expect(css).toMatch(/--font-mono:\s*"JetBrains Mono Nerd Font"/);
    // Explicit stylesheet font-size rules: KaTeX (1em), inline code optical balance (0.9em), and Surface scaling.
    const sizes = [...css.matchAll(/font-size:\s*([^;]+);/g)].map(([, value]) => value.trim());
    expect(sizes).toEqual(['1em', '0.9em', 'max(16px, 1.25vw)']);
  });

  it('uses standard Tailwind/shadcn text sizes across app sources with no stray arbitrary sizes or removed roles', () => {
    const found = sources(SOURCE).flatMap((path) => {
      const name = relative(SOURCE, path);
      if (EXEMPT_ARBITRARY.has(name)) return [];
      return readFileSync(path, 'utf8').split('\n').flatMap((line, index) => DISALLOWED
        .map((pattern) => line.match(pattern)?.[0])
        .filter((match): match is string => Boolean(match))
        .map((match) => `${name}:${index + 1} ${match}`));
    });
    expect(found).toEqual([]);
  });

  it('merges Tailwind text sizes cleanly alongside text colours', () => {
    expect(cn('text-xs', 'text-muted-foreground')).toBe('text-xs text-muted-foreground');
    expect(cn('text-xs text-foreground', 'text-sm/relaxed')).toBe('text-foreground text-sm/relaxed');
  });
});

describe("a thread's transcript typography", () => {
  const transcripts = {
    showcase: () => createAcpShowcaseTranscript(createFinishedTurnsTranscript('showcase', Date.now() - 20 * 60_000)),
    markdown: createMarkdownShowcaseTranscript,
  };

  it('sets agent prose, user bubbles and the composer in text-sm/relaxed', () => {
    const root = shown(transcripts.markdown());
    const sizes = (selector: string) => [...new Set([...root.querySelectorAll(selector)].map(nearestTextClass))];
    expect(sizes('[data-slot="message-response"]')).toEqual(['text-sm/relaxed']);
    expect(sizes('[data-slot="bubble-content"]')).toEqual(['text-sm/relaxed']);
    expect(sizes('textarea')).toEqual(['text-sm/relaxed']);
  });

  it("steps Markdown's headings proportionally above text-sm prose", () => {
    const { container } = render(<MessageResponse>{'# One\n\n## Two\n\n### Three\n\n#### Four\n\n##### Five\n\n###### Six'}</MessageResponse>);
    const headings = [...container.querySelectorAll('h1, h2, h3, h4, h5, h6')];
    expect(headings.map((heading) => `${heading.tagName} ${nearestTextClass(heading)}`)).toEqual([
      'H1 text-lg',
      'H2 text-base',
      'H3 text-sm',
      'H4 text-sm',
      'H5 text-sm',
      'H6 text-sm',
    ]);
    headings.forEach((heading) => {
      expect(heading).toHaveClass('font-heading', 'font-semibold');
    });
  });

  it('keeps tool output in mono text-xs/relaxed and transcript chrome in compact base-mira sizes', () => {
    const root = shown(transcripts.showcase());
    const outputs = [...root.querySelectorAll('[data-slot="terminal-output"] pre, [data-slot="tool-content"] pre')];
    expect(outputs.length).toBeGreaterThan(0);
    outputs.forEach((pre) => {
      expect(pre).toHaveClass('font-mono', 'text-xs/relaxed');
    });
    expect(nearestTextClass(root.querySelector('[data-slot="tool-row"] button, [data-slot="tool-row"] > div'))).toBe('text-xs');
    expect(nearestTextClass(root.querySelector('[data-slot="work-log"] > button'))).toBe('text-xs');
    expect(nearestTextClass(root.querySelector('[data-slot="thought-step"] > button, [data-slot="reasoning-trigger"]'))).toBe('text-xs');
    expect(nearestTextClass(root.querySelector('[data-slot="message-origin"]'))).toBe('text-xs');
  });
});
