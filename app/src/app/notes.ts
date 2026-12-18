import { tauriCore } from '@/mac/routes';

// Ink is an immutable key within a note. Original drawing bytes stay in the
// core on Mac and phone. A caption is editable independently of the PNG.
export type Cell = { id: string; text: string; ink?: string };
export type Page = { id: string; title: string; revision: number; cells: Cell[] };
export type Loaded = { page: Page; images: Record<string, string> };
export type NoteTitle = { id: string; title: string; updated: number };
export type RecentNote = NoteTitle & { excerpt: string; thumbnail: string | null };

export type Notes = {
  titles(): Promise<NoteTitle[]>;
  recent(): Promise<RecentNote[]>;
  load(id: string): Promise<Loaded>;
  save(page: Page): Promise<number>;
  finish(id: string, revision: number, exportCopy: boolean): Promise<void>;
  pencil?(id?: string): Promise<void>;
  onTitlesChanged?(refresh: () => void): () => void;
};

export const localNotes: Notes = {
  titles: () => tauriCore.invoke('note_titles'),
  recent: () => tauriCore.invoke('recent_notes'),
  load: (id) => tauriCore.invoke('load_note', { id }),
  save: (page) => tauriCore.invoke('save_note', { page }),
  finish: (id, revision, exportCopy) => tauriCore.invoke('finish_note', { id, revision, export: exportCopy }),
};

export const newCell = (text = ''): Cell => ({ id: crypto.randomUUID(), text });
export const blankNote = (): Loaded => ({
  page: { id: crypto.randomUUID(), title: '', revision: 0, cells: [newCell()] }, images: {},
});

/** At most one save in flight. Coalesce later edits into the next complete
 * Page. A failed attempt retains the newest Page for an explicit retry. */
export class NoteWriter {
  private pending?: Page;
  private saving?: Promise<number>;

  constructor(private notes: Notes, private revision: number) {}

  edit(page: Page) {
    this.pending = page;
    return this.flush();
  }

  flush(): Promise<number> {
    if (!this.saving && this.pending) this.saving = this.write();
    return this.saving ?? Promise.resolve(this.revision);
  }

  private async write() {
    try {
      while (this.pending) {
        const page = this.pending;
        this.revision = await this.notes.save({ ...page, revision: this.revision });
        if (this.pending === page) this.pending = undefined;
      }
      return this.revision;
    } finally {
      this.saving = undefined;
    }
  }
}
