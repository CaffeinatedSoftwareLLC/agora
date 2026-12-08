import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api, ApiError } from '../../lib/api';
import { BudgetsSection, type Budget } from './BudgetsSection';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const budget = (over: Partial<Budget> = {}): Budget => ({
  limitMicros: 25_000_000, period: 'none', periodStart: '2026-12-08T10:00:00.000Z', resetsAt: null,
  spentMicros: 7_250_000, leftMicros: 17_750_000, unpricedTokens: 0, exhausted: false, ...over,
});

describe('a member sees their own budget', () => {
  it('spent, left and since when, in plain words; nothing of anyone else', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ isOwner: false, mine: budget({ unpricedTokens: 120_000 }) });
    render(<BudgetsSection serverId="S" />);
    const mine = await screen.findByTestId('my-budget');
    expect(mine.textContent).toContain('Spent $7.25 of $25.00 since Dec 8, 2026. Left: $17.75.');
    expect(mine.textContent).toContain('Plus 120,000 tokens that could not be priced. They are not in the amount spent.');
    expect(screen.queryByText('Everyone in this server')).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(api.get).toHaveBeenCalledWith('/servers/S/budgets');
  });

  it('a used-up monthly budget says so and when it starts again', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ isOwner: false,
      mine: budget({ period: 'monthly', resetsAt: '2027-01-01T00:00:00.000Z', spentMicros: 26_000_000, leftMicros: 0, exhausted: true }) });
    render(<BudgetsSection serverId="S" />);
    const mine = await screen.findByTestId('my-budget');
    expect(mine.textContent).toContain('Spent $26.00 of $25.00 this month (starts again Jan 1, 2027, UTC). Left: $0.00.');
    expect(within(mine).getByRole('status').textContent).toContain("Your agents start no new work until the server's owner raises or resets your budget.");
  });

  it('no budget is no limit', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ isOwner: false, mine: null });
    render(<BudgetsSection serverId="S" />);
    expect((await screen.findByTestId('my-budget')).textContent).toBe('You have no budget on this server: what your agents spend has no limit.');
  });

  it('a server too old to have budgets: the section is not shown', async () => {
    vi.spyOn(api, 'get').mockRejectedValue(new ApiError(404, 'not_found'));
    const { container } = render(<BudgetsSection serverId="S" />);
    await waitFor(() => expect(api.get).toHaveBeenCalled());
    expect(container.querySelector('#budgets')).toBeNull();
  });
});

describe('the server owner sets everyone\'s', () => {
  const people = () => ({
    isOwner: true, mine: null,
    people: [
      { userId: 'A', username: 'ann', budget: budget() },
      { userId: 'B', username: 'ben', budget: null },
    ],
  });

  it('a table of people with budget and spend; a budget is set in dollars and saved as micro-dollars', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(people());
    const put = vi.spyOn(api, 'put').mockResolvedValue({});
    render(<BudgetsSection serverId="S" />);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Spent $7.25 since Dec 8, 2026')).toBeTruthy();
    expect(within(table).getByText('No budget: no limit')).toBeTruthy();
    expect((screen.getByRole('spinbutton', { name: 'Budget in dollars for ann' }) as HTMLInputElement).value).toBe('25.00');

    fireEvent.change(screen.getByRole('spinbutton', { name: 'Budget in dollars for ben' }), { target: { value: '25' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Period for ben' }), { target: { value: 'monthly' } });
    const benRow = screen.getByRole('spinbutton', { name: 'Budget in dollars for ben' }).closest('tr')!;
    fireEvent.click(within(benRow).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/servers/S/budgets/B', { limitMicros: 25_000_000, period: 'monthly' }));
    // Saved: the list is read again
    await waitFor(() => expect(api.get).toHaveBeenCalledTimes(2));
    // Ben has no budget yet: nothing to reset or remove
    expect(within(benRow).queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('reset and remove on a person who has one; the server\'s reason for a refusal is shown', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(people());
    const put = vi.spyOn(api, 'put').mockResolvedValue({});
    const del = vi.spyOn(api, 'delete').mockResolvedValue({});
    render(<BudgetsSection serverId="S" />);
    const annRow = (await screen.findByRole('spinbutton', { name: 'Budget in dollars for ann' })).closest('tr')!;
    fireEvent.click(within(annRow).getByRole('button', { name: 'Reset count' }));
    await waitFor(() => expect(put).toHaveBeenCalledWith('/servers/S/budgets/A', { limitMicros: 25_000_000, period: 'none', reset: true }));
    fireEvent.click(within(annRow).getByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(del).toHaveBeenCalledWith('/servers/S/budgets/A'));

    put.mockRejectedValueOnce(new ApiError(409, 'budget_needs_token_counts', { message: 'ben owns the box "benbox", in live terminal mode.' }));
    const benRow = screen.getByRole('spinbutton', { name: 'Budget in dollars for ben' }).closest('tr')!;
    fireEvent.change(within(benRow).getByRole('spinbutton'), { target: { value: '10' } });
    fireEvent.click(within(benRow).getByRole('button', { name: 'Save' }));
    expect((await within(benRow).findByRole('alert')).textContent).toBe('ben owns the box "benbox", in live terminal mode.');
  });

  it('an empty or negative amount cannot be saved', async () => {
    vi.spyOn(api, 'get').mockResolvedValue(people());
    render(<BudgetsSection serverId="S" />);
    const field = await screen.findByRole('spinbutton', { name: 'Budget in dollars for ben' });
    const save = within(field.closest('tr')!).getByRole('button', { name: 'Save' });
    expect(save).toBeDisabled();
    fireEvent.change(field, { target: { value: '-3' } });
    expect(save).toBeDisabled();
  });
});
