import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { api, ApiError } from '../../lib/api';
import { ModelPrices, type ModelPriceRow } from './ModelPrices';
import { dollars } from './modelPriceText';

const sonnet: ModelPriceRow = {
  id: 'A'.repeat(26), provider: 'anthropic', model: 'claude-sonnet-5-5', inputPriceMicrosPerMtok: 2_000_000, outputPriceMicrosPerMtok: 10_000_000,
  cachedInputPriceMicrosPerMtok: 100_000, cacheWritePriceMicrosPerMtok: 2_500_000, note: 'Cache writes at the 5-minute price.',
  sourceUrl: 'https://platform.claude.com/docs/en/about-claude/pricing', checkedOn: '2026-12-04', origin: 'seed', updatedAt: '2026-12-04T00:00:00Z',
};
const neon: ModelPriceRow = {
  id: 'B'.repeat(26), provider: 'google', model: 'gemini-4-neon', inputPriceMicrosPerMtok: 3_000_000, outputPriceMicrosPerMtok: 15_000_000,
  cachedInputPriceMicrosPerMtok: 150_000, cacheWritePriceMicrosPerMtok: null, note: null,
  sourceUrl: 'javascript:alert(1)', checkedOn: null, origin: 'owner', updatedAt: '2026-12-04T00:00:00Z',
};

beforeEach(() => { vi.spyOn(window, 'confirm').mockReturnValue(true); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const fill = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

test('shows dollars per million tokens as the provider writes them', () => {
  expect(dollars(2_000_000)).toBe('$2');
  expect(dollars(75_000)).toBe('$0.075');
  expect(dollars(12_500_000)).toBe('$12.5');
  expect(dollars(0)).toBe('$0');
  expect(dollars(null)).toBe('as input');
});

test('lists the rows with their prices, whose they are, the date and a source link only for https', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ prices: [sonnet, neon] });
  render(<ModelPrices />);
  const table = await screen.findByRole('table', { name: 'Model prices' });
  const rows = within(table).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(2);
  expect(rows[0]).toHaveTextContent('anthropic');
  expect(rows[0]).toHaveTextContent('claude-sonnet-5-5');
  expect(rows[0]).toHaveTextContent('built in');
  expect(rows[0]).toHaveTextContent('$2');
  expect(rows[0]).toHaveTextContent('$10');
  expect(rows[0]).toHaveTextContent('$0.1');
  expect(rows[0]).toHaveTextContent('$2.5');
  expect(rows[0]).toHaveTextContent('2026-12-04');
  expect(rows[0]).toHaveTextContent('Cache writes at the 5-minute price.');
  expect(within(rows[0]).getByRole('link', { name: 'source' })).toHaveAttribute('href', sonnet.sourceUrl);
  expect(within(rows[0]).getByRole('link', { name: 'source' })).toHaveAttribute('rel', 'noopener noreferrer');
  expect(rows[1]).toHaveTextContent('yours');
  // No cache write price: charged as input
  expect(rows[1]).toHaveTextContent('as input');
  // A stored address that is not https is never made a link
  expect(within(rows[1]).queryByRole('link')).not.toBeInTheDocument();
});

test('adds a model: dollars typed, whole micro-dollars sent', async () => {
  const get = vi.spyOn(api, 'get').mockResolvedValue({ prices: [sonnet] });
  const put = vi.spyOn(api, 'put').mockResolvedValue({ price: { ...neon, model: 'gemini-4-hydrogen' } });
  render(<ModelPrices />);
  await screen.findByRole('table', { name: 'Model prices' });
  fill('Provider', 'google');
  fill('Model ID', 'gemini-4-hydrogen');
  fill('Input ($)', '1.50');
  fill('Output ($)', '7.5');
  fill(/^Cached input/, '0.075');
  fill(/^Checked on/, '2026-12-04');
  fireEvent.click(screen.getByRole('button', { name: 'Add the price' }));
  await waitFor(() => expect(put).toHaveBeenCalledWith('/admin/model-prices', {
    provider: 'google', model: 'gemini-4-hydrogen', inputPriceMicrosPerMtok: 1_500_000, outputPriceMicrosPerMtok: 7_500_000,
    cachedInputPriceMicrosPerMtok: 75_000, cacheWritePriceMicrosPerMtok: null, note: null, sourceUrl: null, checkedOn: '2026-12-04',
  }));
  expect(await screen.findByRole('status')).toHaveTextContent('Saved the price of gemini-4-hydrogen.');
  expect(get).toHaveBeenCalledTimes(2);
});

test('refuses to send a row without both prices or with a price that is not a number', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ prices: [] });
  const put = vi.spyOn(api, 'put');
  render(<ModelPrices />);
  expect(await screen.findByText('No prices yet. Add one below.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add the price' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Give the provider and the model ID.');
  fill('Provider', 'google'); fill('Model ID', 'gemini-4-neon'); fill('Input ($)', '3');
  fireEvent.click(screen.getByRole('button', { name: 'Add the price' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Give the input and the output price');
  fill('Output ($)', '15'); fill(/^Cache write/, 'free');
  fireEvent.click(screen.getByRole('button', { name: 'Add the price' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('A cache price is a number of dollars, or empty.');
  expect(put).not.toHaveBeenCalled();
});

test('changes a row: the form opens with its values, and its provider and model stay fixed', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ prices: [sonnet] });
  const put = vi.spyOn(api, 'put').mockResolvedValue({ price: { ...sonnet, origin: 'owner' } });
  render(<ModelPrices />);
  fireEvent.click(await screen.findByRole('button', { name: 'Change the price of claude-sonnet-5-5' }));
  expect(screen.getByRole('heading', { name: 'Change the price of claude-sonnet-5-5' })).toBeInTheDocument();
  expect(screen.getByLabelText('Provider')).toBeDisabled();
  expect(screen.getByLabelText('Model ID')).toBeDisabled();
  expect(screen.getByLabelText('Input ($)')).toHaveValue('2');
  expect(screen.getByLabelText(/^Cache write/)).toHaveValue('2.5');
  fill('Input ($)', '3');
  fireEvent.click(screen.getByRole('button', { name: 'Save the change' }));
  await waitFor(() => expect(put).toHaveBeenCalled());
  expect(put.mock.calls[0][1]).toMatchObject({ provider: 'anthropic', model: 'claude-sonnet-5-5', inputPriceMicrosPerMtok: 3_000_000,
    outputPriceMicrosPerMtok: 10_000_000, cachedInputPriceMicrosPerMtok: 100_000, cacheWritePriceMicrosPerMtok: 2_500_000, checkedOn: '2026-12-04' });
});

test('removes a row after asking, and says what the server refused in plain words', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ prices: [sonnet] });
  const del = vi.spyOn(api, 'delete').mockResolvedValueOnce({ deleted: true });
  render(<ModelPrices />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove the price of claude-sonnet-5-5' }));
  expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('Runs of that model will have no price'));
  await waitFor(() => expect(del).toHaveBeenCalledWith(`/admin/model-prices/${sonnet.id}`));
  expect(await screen.findByRole('status')).toHaveTextContent('Removed the price of claude-sonnet-5-5.');

  vi.spyOn(api, 'put').mockRejectedValue(new ApiError(400, 'invalid_model'));
  fill('Provider', 'google'); fill('Model ID', 'bad id'); fill('Input ($)', '1'); fill('Output ($)', '2');
  fireEvent.click(screen.getByRole('button', { name: 'Add the price' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That is not a model ID.');
});

test('a cancelled removal sends nothing', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ prices: [sonnet] });
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  const del = vi.spyOn(api, 'delete');
  render(<ModelPrices />);
  fireEvent.click(await screen.findByRole('button', { name: 'Remove the price of claude-sonnet-5-5' }));
  expect(del).not.toHaveBeenCalled();
});
