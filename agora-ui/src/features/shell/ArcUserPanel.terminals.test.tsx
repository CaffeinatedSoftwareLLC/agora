import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ArcUserPanel } from './ArcUserPanel';
import { api } from '../../lib/api';
import { useAuthStore } from '../../stores/authStore';

// The account menu's "My terminals" entry: there only for a person who has a live terminal of their own

function renderPanel() {
  return render(
    <MemoryRouter initialEntries={['/app']}>
      <Routes>
        <Route path="/app" element={<ArcUserPanel compact />} />
        <Route path="/terminals" element={<p>my terminals page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}
const trigger = () => screen.getByRole('button', { name: 'Account menu' });
const itemNames = () => screen.getAllByRole('menuitem').map(el => el.textContent);

let get: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  useAuthStore.setState({ user: { id: 'u1', username: 'Espresso' }, logout: vi.fn(), logoutAll: vi.fn(async () => {}) });
  get = vi.spyOn(api, 'get');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

it('is not in the menu for someone with no live terminal, or when the list cannot be read', async () => {
  get.mockResolvedValue({ terminals: [] });
  renderPanel();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/live-terminals'));
  await userEvent.click(trigger());
  expect(itemNames()).toEqual(['Account & security', 'Log out', 'Log out all sessions']);
  cleanup();
  get.mockRejectedValue(new Error('offline'));
  renderPanel();
  await userEvent.click(trigger());
  expect(itemNames()).toEqual(['Account & security', 'Log out', 'Log out all sessions']);
});

it('says how many there are and opens the page', async () => {
  get.mockResolvedValue({ terminals: [{ sessionId: 'a' }, { sessionId: 'b' }] });
  renderPanel();
  await waitFor(() => expect(get).toHaveBeenCalledWith('/live-terminals'));
  await userEvent.click(trigger());
  await waitFor(() => expect(itemNames()).toEqual(['Account & security', 'My terminals (2)', 'Log out', 'Log out all sessions']));
  await userEvent.click(screen.getByTestId('menu-my-terminals'));
  expect(await screen.findByText('my terminals page')).toBeTruthy();
});
