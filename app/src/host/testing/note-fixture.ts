import type { Notes, Page } from '@/app/notes';

// Synthetic, in-memory Coppermind Pages for the browser checks. No Tauri
// calls or Dispatcher storage, even when running a fixture in a desktop shell.
export function noteFixture(): Notes {
  const pages = new Map<string, Page>();
  function sample(id: string, title: string, text: string) {
    pages.set(id, { id, revision: 1, title, cells: [{ id: 'first', text }] });
  }
  sample('a', 'Release checklist', 'Check the build before the train ride.');
  sample('b', 'Sketches for the studio', 'Window measurements and shelf heights.');
  sample('c', '', 'Private sketch caption');
  const now = Date.now();
  const titles = () => [...pages.values()].map(({ id, title }, i) => ({ id, title, updated: now - (i + 1) * 600_000 }));
  return {
    async titles() { return titles(); },
    async recent() {
      return titles().map(row => ({ ...row, excerpt: pages.get(row.id)!.cells[0].text, thumbnail: null }));
    },
    async load(id) { return { page: pages.get(id)!, images: {} }; },
    async save(page) {
      const revision = page.revision + 1;
      pages.set(page.id, { ...page, revision });
      return revision;
    },
    async finish() {},
  };
}
