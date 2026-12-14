import { afterAll, describe, expect, it, vi } from 'vitest';
import { COMMANDS } from '@/app/commands';
import { accelerator, menuGroups } from './shell';

vi.hoisted(() => vi.stubGlobal('isTauri', true));
afterAll(() => vi.unstubAllGlobals());

describe("the Mac's menu bar", () => {
  it('puts app zoom in View and leaves terminal text size and Block zoom on independent keys', () => {
    const menus = menuGroups();
    expect(menus.find((menu) => menu.title === 'View')?.items).toEqual([
      { id: 'view.actualSize', title: 'Actual Size', accelerator: 'CmdOrCtrl+0' },
      { id: 'view.zoomIn', title: 'Zoom In', accelerator: 'CmdOrCtrl+=' },
      { id: 'view.zoomOut', title: 'Zoom Out', accelerator: 'CmdOrCtrl+-' },
    ]);
    const block = menus.find((menu) => menu.title === 'Block')!.items;
    expect(block.find((item) => item.id === 'block.zoom')?.accelerator).toBe('CmdOrCtrl+Shift+Enter');
    expect(block.filter((item) => item.id.startsWith('terminal.')).map((item) => item.accelerator))
      .toEqual(['CmdOrCtrl+Alt+=', 'CmdOrCtrl+Alt+-', 'CmdOrCtrl+Alt+0']);
  });

  it('lists every command of the app, a menu for each group, in the table’s order', () => {
    const groups = menuGroups();
    expect(groups.map(({ title }) => title)).toEqual(['Session', 'Tab', 'Block', 'Go', 'View']);
    expect(groups.flatMap(({ items }) => items.map(({ id }) => id)).sort()).toEqual(COMMANDS.map(({ id }) => id).sort());
    expect(groups[2].items.slice(0, 2)).toEqual([
      { id: 'block.splitRight', title: 'Split Right', accelerator: 'CmdOrCtrl+D' },
      { id: 'block.splitDown', title: 'Split Down', accelerator: 'CmdOrCtrl+Shift+D' },
    ]);
    // A command without a key is listed without one.
    expect(groups[1].items.find(({ id }) => id === 'tab.rename')).toEqual({ id: 'tab.rename', title: 'Rename Tab…' });
  });

  it('spells a command’s key as the menu bar takes it', () => {
    expect(accelerator('Mod+Alt+Left')).toBe('CmdOrCtrl+Alt+Left');
    expect(accelerator('Mod+Shift+]')).toBe('CmdOrCtrl+Shift+]');
    expect(accelerator('Mod+Shift+Enter')).toBe('CmdOrCtrl+Shift+Enter');
  });
});
