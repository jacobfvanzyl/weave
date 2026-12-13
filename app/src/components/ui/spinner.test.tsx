import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Spinner } from './spinner';

it('spans one wave with eight evenly phased bars and a single accessible status', () => {
  render(<Spinner aria-label='Opening the thread' />);
  const spinner = screen.getByRole('status', { name: 'Opening the thread' });
  const bars = Array.from(spinner.querySelectorAll('rect'));
  expect(bars).toHaveLength(8);
  expect(new Set(bars.map((bar) => bar.style.animationDelay)).size).toBe(8);
  expect(bars.every((bar) => bar.getAttribute('color')?.startsWith('var(--'))).toBe(true);
  expect(new Set(bars.map((bar) => bar.getAttribute('color'))).size).toBe(8);
  expect(screen.getAllByRole('status')).toHaveLength(1);
});

it('has a readable still shape and can accompany an existing label without a second announcement', () => {
  const { container } = render(<button><Spinner aria-hidden />Starting…</button>);
  expect(screen.getByRole('button')).toHaveAccessibleName('Starting…');
  expect(screen.queryByRole('status')).toBeNull();
  const scales = Array.from(container.querySelectorAll('rect'), (rect) => rect.style.transform);
  expect(new Set(scales).size).toBeGreaterThanOrEqual(4);
});
