import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { fixtureChoices } from '@/host/testing/process-fixture';
import { ThreadResources } from './resource-choices';

function setup() {
  const props = { disabled: false, pending: true, close: vi.fn(), apply: vi.fn(), retry: vi.fn() };
  const menu = fixtureChoices(false);
  const { rerender } = render(<ThreadResources {...props} menu={menu} />);
  const select = (name: string) => screen.getByRole('combobox', { name });
  const button = (name: string | RegExp) => screen.getByRole('button', { name });
  return { user: userEvent.setup(), props, menu, select, button, rerender };
}

it('keeps defaults or pins the exact offer and never assembles a combination across trees', async () => {
  const { user, props, menu, select, button } = setup();
  expect(screen.getByText(/pending request keeps its original target/)).toBeVisible();
  await user.click(button('Pin to Thread'));
  expect(props.apply).toHaveBeenCalledWith(menu.selected, menu.revision);
  await user.selectOptions(select('Environment'), 'build · personal');
  expect(screen.queryByRole('option', { name: 'Mac' })).toBeNull();
  await user.selectOptions(select('Computer'), 'Homelab');
  await user.selectOptions(select('Working Tree'), 'Reader');
  expect(screen.queryByRole('option', { name: 'build · personal' })).toBeNull();
  expect(screen.queryByRole('combobox', { name: 'Computer' })).toBeNull();
  await user.click(button('Apply to Thread'));
  expect(props.apply).toHaveBeenLastCalledWith('reader', menu.revision);
});

it('a second device invalidates an open edit, even if the same option is still listed', async () => {
  const { user, props, menu, select, button, rerender } = setup();
  await user.selectOptions(select('Computer'), 'Mac');
  const changed = fixtureChoices(false, 'reader/web/auto');
  expect(changed.revision).not.toBe(menu.revision);
  rerender(<ThreadResources {...props} menu={changed} />);
  expect(screen.getByRole('alert')).toHaveTextContent('Resources changed');
  expect(button('Apply to Thread')).toBeDisabled();
  expect(props.apply).not.toHaveBeenCalled();
  await user.click(button('Use personal defaults'));
  await user.click(button('Apply to Thread'));
  expect(props.apply).toHaveBeenCalledWith('inherit', changed.revision);
});

it('can clear a withdrawn pin with no default or retry a failed read without applying work', async () => {
  const { user, props, menu, button, rerender } = setup();
  rerender(
    <ThreadResources
      {...props}
      menu={{ ...menu, source: 'unavailable', inherited: null, selected: null, options: [] }}
    />,
  );
  expect(screen.getByRole('alert')).toHaveTextContent('unavailable');
  expect(button('Apply to Thread')).toBeDisabled();
  await user.click(button('Clear selection'));
  await user.click(button('Apply to Thread'));
  expect(props.apply).toHaveBeenCalledWith('inherit', menu.revision);
  rerender(<ThreadResources {...props} />);
  await user.click(button('Retry'));
  expect(props.retry).toHaveBeenCalledOnce();
  expect(props.apply).toHaveBeenCalledOnce();
});

it('loads a tree beyond the first page and pins exactly the returned offer', async () => {
  const { props, rerender, user, menu, select, button } = setup();
  const tree = { id: 'p-01234567891012345678', name: 'Archive', version: 1, createdAt: 1, project: null };
  const offer = { ...menu.options[0], id: 'remote-offer', tree: tree.id, label: tree.name };
  const load = vi.fn(async () => ({ ...menu, revision: 'focused', options: [...menu.options, offer] }));
  const library = { trees: new Map([[tree.id, tree]]), load };
  rerender(<ThreadResources {...props} menu={menu} library={library} />);
  await user.selectOptions(select('Working Tree'), tree.id);
  expect(load).toHaveBeenCalledWith(tree.id);
  await user.click(button('Apply to Thread'));
  expect(props.apply).toHaveBeenCalledWith('remote-offer', 'focused', tree.id);
  rerender(<ThreadResources {...props} menu={{ ...menu, revision: 'elsewhere' }} library={library} />);
  expect(button('Apply to Thread')).toBeDisabled();
});
