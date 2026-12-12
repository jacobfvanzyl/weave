import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { AppActions, ScheduleRun, ScheduleSummary } from '@/app/app-controller';
import { useMockController } from '@/app/use-mock-controller';
import { BotPage } from './bot-page';
import { BotSchedules } from './bot-schedules';

function Page({ name = 'Reader', actions, offline = false }: { name?: string; actions?: Partial<AppActions>; offline?: boolean }) {
  const controller = useMockController('list');
  const model = controller.model;
  return (
    <BotPage open phone bot={model.bots?.find((bot) => bot.name === name)} onOpenThread={() => {}} onBringIn={() => {}} onOpenChange={() => {}} onRemoved={() => {}}
      controller={{
        actions: { ...controller.actions, ...actions },
        model: offline ? { ...model, dispatcher: { ...model.dispatcher!, status: 'reconnecting' } } : model,
      }} />
  );
}

const selectSchedules = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('tab', { name: 'Schedules' }));
  return within(screen.getByRole('tabpanel', { name: 'Schedules' }));
};

const newSchedule = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(await screen.findByRole('button', { name: 'New schedule' }));
  return within(await screen.findByRole('dialog', { name: 'New schedule' }));
};

function Panel({ actions }: { actions: Partial<AppActions> }) {
  const controller = useMockController('list');
  return <BotSchedules bot={controller.model.bots![0]} controller={{ model: controller.model, actions: { ...controller.actions, ...actions } }}
    onRead={() => {}} onAsk={() => {}} />;
}

describe('Bot schedules', () => {
  it('refreshes at a due time, follows a run into history and catches up once after the app returns', async () => {
    vi.useFakeTimers();
    try {
      const at = Date.now() + 10_000;
      const schedule: ScheduleSummary = {
        id: 'one', name: 'Reminder', zone: 'UTC', wakeUp: false, cron: '', prompt: 'Check the build.',
        at, nextAt: at, missed: 'latest',
      };
      let run: ScheduleRun | undefined;
      const botSchedules = vi.fn(async () => [{ ...schedule, ...(run && { last: run, nextAt: undefined }) }]);
      const scheduleRuns = vi.fn(async () => run ? [run] : []);
      await act(async () => { render(<Panel actions={{ botSchedules, scheduleRuns }} />); });
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'History for Reminder' })); });
      expect(screen.getByText('No runs yet.')).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(9_000));
      expect(botSchedules).toHaveBeenCalledTimes(1);
      run = { id: 'run', at, state: 'started' };
      await act(() => vi.advanceTimersByTimeAsync(3_000));
      const history = screen.getByRole('list', { name: 'Recent runs of Reminder' });
      expect(history).toHaveTextContent('Started');
      run = { ...run, state: 'finished', outcome: 'ended' };
      await act(() => vi.advanceTimersByTimeAsync(15_000));
      expect(history).toHaveTextContent('Completed');
      expect(botSchedules).toHaveBeenCalledTimes(3);
      act(() => { window.dispatchEvent(new Event('blur')); });
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(botSchedules).toHaveBeenCalledTimes(3);
      act(() => { window.dispatchEvent(new Event('focus')); });
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(botSchedules).toHaveBeenCalledTimes(4);
      expect(scheduleRuns).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps keyboard focus during idle checks and waits while confirming a manual run', async () => {
    vi.useFakeTimers();
    try {
      const items: ScheduleSummary[] = [{
        id: 'daily', name: 'Report', zone: 'UTC', wakeUp: false, cron: '0 9 * * *', prompt: 'Review results.', missed: 'latest',
      }];
      let finish!: (items: ScheduleSummary[]) => void;
      const botSchedules = vi.fn<NonNullable<AppActions['botSchedules']>>()
        .mockResolvedValueOnce(items)
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
      await act(async () => { render(<Panel actions={{ botSchedules }} />); });
      const run = screen.getByRole('button', { name: 'Run Report now' });
      run.focus();
      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(botSchedules).toHaveBeenCalledTimes(2);
      expect(run).toBeEnabled();
      expect(run).toHaveFocus();
      await act(async () => { finish(items); });
      expect(run).toHaveFocus();
      fireEvent.click(run);
      expect(screen.getByRole('alertdialog', { name: 'Run Report now?' })).toBeInTheDocument();
      await act(() => vi.advanceTimersByTimeAsync(120_000));
      expect(botSchedules).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('adds a one-off in the Bot’s zone, preserving the draft through a rejected name and keeping unsaved settings', async () => {
    const user = userEvent.setup();
    render(<Page />);
    const name = await screen.findByLabelText('Name');
    await user.type(name, ' draft');
    const page = await selectSchedules(user);
    expect(await page.findByText('No schedules yet')).toBeInTheDocument();
    expect(page.getByRole('button', { name: 'Ask Reader in chat' })).toBeInTheDocument();
    const dialog = await newSchedule(user);
    expect(dialog.getByLabelText('Time zone')).toHaveValue('Africa/Johannesburg');
    const create = dialog.getByRole('button', { name: 'Create schedule' });
    expect(create).toBeDisabled();
    await user.type(dialog.getByLabelText('Schedule name'), 'morning-sweep');
    await user.type(dialog.getByLabelText('Message'), 'Check the last build.');
    fireEvent.change(dialog.getByLabelText('Date'), { target: { value: '2002-02-03' } });
    await user.click(create);
    expect(await dialog.findByText(/in the future/)).toBeInTheDocument();
    fireEvent.change(dialog.getByLabelText('Date'), { target: { value: '2099-02-03' } });
    await user.click(create);
    expect(await dialog.findByText(/morning-sweep already/)).toBeInTheDocument();
    expect(dialog.getByLabelText('Message')).toHaveValue('Check the last build.');
    await user.clear(dialog.getByLabelText('Schedule name'));
    await user.type(dialog.getByLabelText('Schedule name'), 'Build report');
    await user.click(create);
    expect(await page.findByText('Build report')).toBeInTheDocument();
    expect(page.getByText(/Once.*2099.*Africa\/Johannesburg/)).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'History for Build report' }));
    expect(await page.findByText('No runs yet.')).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Reader draft');
  });

  it('makes a weekly schedule with catch-up disabled and confirms a manual run before recording it', async () => {
    const user = userEvent.setup();
    render(<Page />);
    const page = await selectSchedules(user);
    const dialog = await newSchedule(user);
    await user.type(dialog.getByLabelText('Schedule name'), 'Review');
    await user.type(dialog.getByLabelText('Message'), 'Read the reports.');
    await user.selectOptions(dialog.getByLabelText('Repeat'), 'weekly');
    await user.selectOptions(dialog.getByLabelText('Day of the week'), '5');
    fireEvent.change(dialog.getByLabelText('Time'), { target: { value: '07:25' } });
    expect(dialog.getByRole('status')).toHaveTextContent(/Next run.*07:25/);
    await user.click(dialog.getByRole('checkbox', { name: 'Catch up on the latest missed run' }));
    await user.click(dialog.getByRole('button', { name: 'Create schedule' }));
    expect(await page.findByText(/Every Friday at 07:25/)).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'Pause Review' }));
    expect(await page.findByRole('button', { name: 'Resume Review' })).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'History for Review' }));
    expect(page.getByText('Skips missed runs.')).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'Run Review now' }));
    const confirm = await screen.findByRole('alertdialog', { name: 'Run Review now?' });
    expect(within(confirm).getByText('Read the reports.')).toBeInTheDocument();
    await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
    expect(page.getByText('No runs yet.')).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'Run Review now' }));
    await user.click(await screen.findByRole('button', { name: 'Run now' }));
    const history = await page.findByRole('list', { name: 'Recent runs of Review' });
    expect(within(history).getAllByRole('listitem')).toHaveLength(1);
    expect(history).toHaveTextContent('Completed · Manual');
    await user.click(page.getByRole('button', { name: 'Resume Review' }));
    expect(await page.findByRole('button', { name: 'Pause Review' })).toBeInTheDocument();
  });

  it('keeps the message during a disconnect and explains a leap-day schedule', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Page />);
    const page = await selectSchedules(user);
    const dialog = await newSchedule(user);
    await user.type(dialog.getByLabelText('Schedule name'), 'Leap day');
    await user.type(dialog.getByLabelText('Message'), 'Prepare a report.');
    await user.selectOptions(dialog.getByLabelText('Repeat'), 'yearly');
    await user.selectOptions(dialog.getByLabelText('Day of the month'), '31');
    await user.selectOptions(dialog.getByLabelText('Month'), '2');
    expect(dialog.getByLabelText('Day of the month')).toHaveValue('29');
    expect(dialog.getByText('Only runs in leap years.')).toBeInTheDocument();
    const create = dialog.getByRole('button', { name: 'Create schedule' });
    rerender(<Page offline />);
    expect(create).toBeDisabled();
    expect(dialog.getByText(/Reconnect to the Dispatcher to create/)).toBeInTheDocument();
    rerender(<Page />);
    expect(dialog.getByLabelText('Message')).toHaveValue('Prepare a report.');
    await user.click(create);
    expect(await page.findByText(/Every February 29 at 09:00/)).toBeInTheDocument();
    await waitFor(() => expect(page.getByRole('button', { name: 'New schedule' })).toHaveFocus());
  });

  it('shows skipped and failed runs with their reasons and handles a paused Bot', async () => {
    const user = userEvent.setup();
    const { rerender } = render(<Page name='Gardener' />);
    const page = await selectSchedules(user);
    await user.click(await page.findByRole('button', { name: 'History for weekly-prune' }));
    const history = await page.findByRole('list', { name: 'Recent runs of weekly-prune' });
    expect(within(history).getAllByRole('listitem')).toHaveLength(2);
    expect(history).toHaveTextContent('Skipped');
    expect(history).toHaveTextContent('A previous run was still in progress.');
    await user.click(within(history).getByRole('button', { name: /View thread for weekly-prune/ }));
    const reader = await screen.findByRole('dialog', { name: 'Dependency updates' });
    expect(within(reader).queryByRole('textbox', { name: 'Message agent' })).not.toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Dependency updates' })).not.toBeInTheDocument());
    rerender(<Page name='Sentinel' />);
    const sentinel = await selectSchedules(user);
    await user.click(await sentinel.findByRole('button', { name: 'History for disk-watch' }));
    const failed = await sentinel.findByRole('list', { name: 'Recent runs of disk-watch' });
    expect(failed).toHaveTextContent('Failed');
    expect(failed).toHaveTextContent('The agent needs you to sign in.');
    const dialog = await newSchedule(user);
    expect(dialog.getByText(/Sentinel is paused/)).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'New schedule' })).not.toBeInTheDocument());
    expect(sentinel.getByText('disk-watch')).toBeInTheDocument();
  });

  it('waits for a connection, reports failures and retries a failed list on refresh', async () => {
    const user = userEvent.setup();
    const list = vi.fn<NonNullable<AppActions['botSchedules']>>().mockRejectedValueOnce(new Error('Temporarily busy.')).mockResolvedValue([]);
    const { rerender } = render(<Page offline actions={{ botSchedules: list }} />);
    const page = await selectSchedules(user);
    expect(page.getByText(/Reconnect to the Dispatcher/)).toBeInTheDocument();
    expect(page.getByRole('button', { name: 'New schedule' })).toBeDisabled();
    expect(list).not.toHaveBeenCalled();
    rerender(<Page actions={{ botSchedules: list }} />);
    expect(await page.findByText('Temporarily busy.')).toBeInTheDocument();
    await user.click(page.getByRole('button', { name: 'Refresh schedules' }));
    expect(await page.findByText('No schedules yet')).toBeInTheDocument();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
