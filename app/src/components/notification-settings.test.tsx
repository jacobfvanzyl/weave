import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useMockController } from '@/app/use-mock-controller';
import { NotificationSettings } from './notification-settings';

function Settings() {
  const controller = useMockController('inbox');
  return <NotificationSettings controller={controller} />;
}

it('keeps mode and delay independent when switching between global, Project and Bot rules', async () => {
  render(<Settings />);
  const field = (name: string) => screen.getByRole('combobox', { name });
  const change = async (name: string, value: string) => {
    fireEvent.change(field(name), { target: { value } });
    await waitFor(() => expect(field(name)).toHaveValue(value));
    await waitFor(() => expect(field('Rules for')).toBeEnabled());
  };
  expect(field('Questions')).toHaveValue('alerts');
  expect(field('Questions alert delay')).toHaveValue('30');
  expect(field('Final failures')).toHaveValue('off');
  expect(field('Expired sign-ins')).toHaveValue('off');
  await change('Questions alert delay', '60');
  await change('Rules for', 'p-weave');
  expect(screen.queryByRole('combobox', { name: 'Expired sign-ins' })).toBeNull();
  expect(field('Questions')).toHaveValue('');
  await change('Questions', 'inbox');
  await change('Rules for', 'b-scout');
  await change('Questions', 'alerts');
  await change('Questions alert delay', '15');
  await change('Questions', '');
  expect(field('Questions alert delay')).toHaveValue('15');
  await change('Rules for', 'p-weave');
  expect(field('Questions')).toHaveValue('inbox');
  await change('Rules for', 'global');
  expect(field('Questions alert delay')).toHaveValue('60');
});
