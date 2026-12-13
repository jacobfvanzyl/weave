import type { ComponentPropsWithoutRef } from 'react';
import { cn } from '@/lib/utils';

// Space the bars evenly over one cycle. The still heights match the first
// frame, so Reduce Motion keeps the same recognizable shape.
const colors = ['--unread', '--info', '--success', '--warning', '--zed-peach', '--destructive', '--primary', '--ring'];
const bars = colors.map((color, index) => {
  const phase = (index + 1) / colors.length;
  const height = 0.625 - 0.375 * Math.cos(phase * 2 * Math.PI);
  return (
    <rect key={color} x={4 * index} width={3} height={24} rx={1.25} color={`var(${color})`} fill='currentColor'
      style={{ animationDelay: `calc(var(--wave-period) * ${-phase})`, transform: `scaleY(${height.toFixed(3)})` }} />
  );
});

export function Spinner({ className, 'aria-hidden': hidden, ...props }: Omit<ComponentPropsWithoutRef<'svg'>, 'children'>) {
  const decorative = hidden === true || hidden === 'true';
  return (
    <svg data-slot='spinner' viewBox='0 0 32 24' focusable='false' aria-hidden={hidden}
      role={decorative ? undefined : 'status'} aria-label={decorative ? undefined : 'Loading'}
      className={cn('inline-block size-5 shrink-0 align-middle', className)} {...props}>
      {bars}
    </svg>
  );
}
