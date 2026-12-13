import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import type { TranscriptPlan } from './acp-transcript';
import { PlanView } from './plan-view';

const plan: TranscriptPlan = {
  id: 'plan', kind: 'plan', planId: 'stable', format: 'entries',
  entries: [
    { content: 'Inspect the protocol', priority: 'high', status: 'completed' },
    { content: 'Implement the views', priority: 'medium', status: 'in_progress' },
    { content: 'Run acceptance', priority: 'low', status: 'pending' },
  ],
};

describe('PlanView', () => {
  it('keeps progress visible and the disclosure closed across updates', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<PlanView plan={plan} />);
    const header = screen.getByRole('button', { name: 'Plan 1 of 3 done', expanded: true });
    expect(screen.queryByText('entries')).not.toBeInTheDocument();
    await user.click(within(header).getByText('Plan'));
    expect(screen.queryByRole('list')).not.toBeInTheDocument();
    rerender(<PlanView plan={{ ...plan, entries: plan.entries?.map(entry => ({ ...entry, status: 'completed' })) }} />);
    expect(screen.getByRole('button', { name: 'Plan 3 of 3 done', expanded: false })).toBe(header);
    header.focus();
    await user.keyboard('{Enter}');
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
  });

  it('communicates each status and priority without relying on the icons', () => {
    render(<PlanView plan={plan} />);
    const [first, second, third] = screen.getAllByRole('listitem');
    expect(first).toHaveTextContent(/Completed.*Inspect the protocol.*high priority/);
    expect(second).toHaveTextContent(/In progress.*Implement the views.*medium priority/);
    expect(third).toHaveTextContent(/Pending.*Run acceptance.*low priority/);
  });

  it('distinguishes an empty plan from a plan supplied as a document', () => {
    const { rerender } = render(<PlanView plan={{ ...plan, entries: [] }} />);
    expect(screen.getByText('No steps yet')).toBeVisible();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    rerender(<PlanView plan={{ ...plan, format: 'file', entries: undefined, uri: 'file:///project/Plan.md' }} />);
    expect(screen.getByText('file:///project/Plan.md')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Plan' })).toBeVisible();
    expect(screen.queryByText(/of 0 done/)).not.toBeInTheDocument();
  });
});
