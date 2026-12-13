import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { WorkspaceContext } from '@/app/workspace';
import type { Destination } from '@/session/work-index';
import { CommandPalette } from './command-palette';

const entries = Array.from({ length: 1800 }, (_, index): Destination => ({
  kind: 'Thread', key: String(index), session: 'main', id: `thread:${index}`,
  title: `Review interface ${index}`, detail: 'Main', keywords: 'release', at: 1800 - index,
}));

function palette() {
  const open = vi.fn();
  const view = (work: Destination[]) => (
    <WorkspaceContext.Provider value={{
      work, waiting: [], pinned: [], pins: new Set(), actionsFor: () => [], togglePin: vi.fn(), openSearch: vi.fn(), open,
    }}>
      <CommandPalette open onOpenChange={vi.fn()} />
    </WorkspaceContext.Provider>
  );
  const { rerender } = render(view(entries));
  const field = () => screen.getByRole('combobox', { name: 'Search work and commands' });
  const query = (value: string) => fireEvent.change(field(), { target: { value } });
  query('type:thread review');
  return { field, query, open, refresh: (work: Destination[]) => rerender(view(work)) };
}

describe('large work searches', () => {
  it('keeps the highlighted item addressable across wraparound, Actions and a new query', async () => {
    const user = userEvent.setup();
    const { field, query, open } = palette();
    const active = () => {
      const item = screen.getByRole('option', { selected: true });
      expect(field()).toHaveAttribute('aria-activedescendant', item.id);
      return item;
    };
    expect(screen.getAllByRole('option').length).toBeLessThan(50);
    expect(active()).toHaveAttribute('aria-setsize', '1800');
    expect(active()).toHaveAttribute('aria-posinset', '1');
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    fireEvent.keyDown(field(), { key: 'ArrowUp' });
    expect(active()).toHaveAttribute('aria-posinset', '1799');
    fireEvent.keyDown(field(), { key: 'Enter', metaKey: true });
    expect(screen.getByRole('combobox', { name: 'Search actions' })).toBeVisible();
    await user.keyboard('{Escape}');
    expect(active()).toHaveTextContent('Review interface 1798');
    query('type:thread 1265');
    expect(active()).toHaveAttribute('aria-setsize', '1');
    fireEvent.keyDown(field(), { key: 'Enter' });
    await waitFor(() => expect(open).toHaveBeenCalledWith(entries[1265]));
  });

  it('keeps a keyboard choice through a synthetic pointer move and refuses a vanished target', () => {
    const { field, open, refresh } = palette();
    const pointer = { pointerType: 'mouse', clientX: 251, clientY: 403 };
    const row = (index: number) => screen.getByRole('option', { name: new RegExp(`Review interface ${index} Main`) });
    fireEvent.pointerMove(row(5), pointer);
    fireEvent.keyDown(field(), { key: 'ArrowDown' });
    fireEvent.pointerMove(row(7), pointer);
    expect(row(6)).toHaveAttribute('aria-selected', 'true');
    fireEvent.pointerMove(row(8), { ...pointer, clientY: 404 });
    expect(row(8)).toHaveAttribute('aria-selected', 'true');
    refresh(entries.filter((_, index) => index !== 8));
    expect(field()).not.toHaveAttribute('aria-activedescendant');
    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    fireEvent(field(), enter);
    expect(enter.defaultPrevented).toBe(false);
    expect(open).not.toHaveBeenCalled();
  });
});
