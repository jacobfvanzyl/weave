import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { Button } from './button';

it('keeps one accessible action label and prevents a second submission while busy', () => {
  const onClick = vi.fn();
  const { rerender } = render(<Button busy onClick={onClick}>Save</Button>);
  const button = screen.getByRole('button', { name: 'Save' });
  expect(button).toHaveAttribute('aria-busy', 'true');
  expect(button).toBeDisabled();
  expect(button.querySelector('[data-slot=spinner]')).toHaveAttribute('aria-hidden', 'true');
  expect(screen.queryByRole('status')).toBeNull();
  button.click();
  expect(onClick).not.toHaveBeenCalled();

  rerender(<Button onClick={onClick}>Save</Button>);
  expect(button).not.toHaveAttribute('aria-busy');
  expect(button.querySelector('[data-slot=spinner]')).toBeNull();
  button.click();
  expect(onClick).toHaveBeenCalledOnce();
});
