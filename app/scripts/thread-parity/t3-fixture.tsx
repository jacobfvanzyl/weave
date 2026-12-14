// Copied into a temporary directory under T3's apps/web/src by t3.ts. Imports use that checkout.
// Use the role-specific Markdown options from TimelineAssistantRows and TimelineUserMessageRow.
import { it, vi } from 'vite-plus/test';
import { page } from 'vite-plus/test/browser';
import { shouldPreserveAssistantLineBreaks } from '@t3tools/shared/assistantInsights';
import { render } from '../../test/render';
import '../index.css';
import ChatMarkdown from '../components/ChatMarkdown';
import { MESSAGE_HEADING_LEVEL } from '../components/chat/TimelineRowParts';
import { layouts, samples } from './samples';
import { inspectReply, equalReplay } from './inspect.js';

const settings = vi.hoisted(() => ({ mathRenderingEnabled: false, dark: false }));
vi.mock(import('../hooks/useSettings'), async (original) => {
  const mod = await original();
  return {
    ...mod,
    useClientSettings: (select) => {
      const value = { ...mod.getClientSettings(), mathRenderingEnabled: settings.mathRenderingEnabled };
      return select ? select(value) : value;
    },
  };
});
vi.mock(import('../hooks/useTheme'), async (original) => ({
  ...(await original()), useRenderedAppearance: () => settings.dark ? 'dark' : 'light',
}));

// Use the test runner's own transport. No web server, file permissions or clipboard bridge added.
async function picture(element: HTMLElement, name: string) {
  const data = await page.screenshot({ element, save: false });
  console.log('PARITY_PNG ' + name + ' ' + data);
}

for (const { name, width, dark } of layouts) {
  it('draws replies at ' + name + ' width', { timeout: 180_000 }, async () => {
    await page.viewport(width + 24, 1100);
    settings.dark = dark;
    document.documentElement.classList.toggle('dark', dark);
    for (const sample of samples) {
      const key = name + '-' + sample.id;
      settings.mathRenderingEnabled = sample.math === true;
      const container = document.createElement('main');
      container.style.cssText = 'box-sizing:border-box;padding:12px;width:' + (width + 24) + 'px;background:var(--background)';
      await using screen = await render(null, { container });
      const draw = async (id: string, text: string, isStreaming: boolean) => {
        await screen.rerender(
          sample.user ? <ChatMarkdown key={id} text={text} cwd="/demo" lineBreaks parseRawHtml={false}
            className="text-message-foreground user-message-markdown" headingLevelOffset={MESSAGE_HEADING_LEVEL}
            extensions={{ userMessage: true, leadingWhitespace: true }} />
          : <ChatMarkdown key={id} text={text} cwd="/demo" isStreaming={isStreaming} streamingId={id}
            lineBreaks={shouldPreserveAssistantLineBreaks(text)} headingLevelOffset={MESSAGE_HEADING_LEVEL}
            renderInsights previewMarkdownFences onRunShellCommand={() => { throw Error('Unexpected command'); }} />,
        );
        // A cold Shiki language can suspend after the toolbar has appeared.
        if (!isStreaming && ['wide', 'gutter', 'inert', 'stream', 'code', 'document'].includes(sample.id)) {
          await vi.waitFor(() => {
            const blocks = [...container.querySelectorAll('pre')];
            if (blocks.length !== (sample.id === 'code' ? 3 : 1) || blocks.some((el) => !el.innerText.trim())) {
              throw Error('Waiting for the code in ' + id);
            }
          }, { timeout: 20_000 });
        }
        if (!isStreaming && sample.id === 'diagram') {
          await vi.waitFor(() => {
            if (!container.querySelector('[aria-label="Expand diagram"] svg')) throw Error('Waiting for Pele');
          }, { timeout: 12_000 });
        }
        if (!isStreaming && sample.id === 'broken-diagram') {
          await vi.waitFor(() => {
            if (!container.innerText.includes('flowchart LR')) throw Error('Waiting for diagram fallback');
          }, { timeout: 12_000 });
        }
        await document.fonts.ready;
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        return inspectReply(container);
      };
      const stages = [];
      for (let i = 1; i < sample.steps.length; i++) {
        stages.push(await draw(key, sample.steps.slice(0, i).join(''), true));
        await picture(container, key + '-step' + i);
      }
      const text = sample.steps.join('');
      const final = await draw(key, text, false);
      await picture(container, key);
      const cold = await draw(key + '-cold', text, false);
      const replay = equalReplay(final, cold);
      console.log('PARITY_JSON ' + JSON.stringify({ key, stages, final, replay, ...(!replay ? { cold } : {}) }));
    }
  });
}
