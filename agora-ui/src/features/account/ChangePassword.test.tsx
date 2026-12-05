import { afterEach, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { api, ApiError } from '../../lib/api';
import { ChangePassword } from './ChangePassword';

const startAuthentication = vi.fn();
vi.mock('@simplewebauthn/browser', () => ({
  browserSupportsWebAuthn: () => true,
  startRegistration: vi.fn(),
  startAuthentication: (...a: unknown[]) => startAuthentication(...a),
}));

const here = { id: 'A'.repeat(26), name: 'Laptop', rpId: window.location.hostname, deviceType: 'multiDevice', backedUp: true, createdAt: '2026-10-01T00:00:00Z', lastUsedAt: null };
const elsewhere = { ...here, id: 'B'.repeat(26), rpId: 'other.example' };

afterEach(() => { cleanup(); vi.restoreAllMocks(); startAuthentication.mockReset(); });

function fill(label: string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

test('changes the password with the current one', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ passkeys: [] });
  const put = vi.spyOn(api, 'put').mockResolvedValue({ changed: true });
  render(<ChangePassword />);
  const button = screen.getByRole('button', { name: 'Change password' });
  expect(button).toBeDisabled();
  fill('Current password', 'old-password');
  fill('New password (8 characters or more)', 'new-password-1');
  fill('New password again', 'new-password-2');
  expect(screen.getByText('The two new passwords are not the same.')).toBeInTheDocument();
  expect(button).toBeDisabled();
  fill('New password again', 'new-password-1');
  fireEvent.click(button);
  await waitFor(() => expect(put).toHaveBeenCalledWith('/users/@me/password', { newPassword: 'new-password-1', password: 'old-password' }));
  expect(await screen.findByRole('status')).toHaveTextContent('Password changed');
});

test('offers a passkey only when one was added on this address, and uses it', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ passkeys: [here] });
  const post = vi.spyOn(api, 'post').mockResolvedValue({ flowId: 'flow', options: { challenge: 'c' } });
  const put = vi.spyOn(api, 'put').mockResolvedValue({ changed: true });
  startAuthentication.mockResolvedValue({ id: 'cred' });
  render(<ChangePassword />);
  fireEvent.click(await screen.findByRole('button', { name: /use a passkey instead/ }));
  expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument();
  fill('New password (8 characters or more)', 'new-password-1');
  fill('New password again', 'new-password-1');
  fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
  await waitFor(() => expect(put).toHaveBeenCalledWith('/users/@me/password', { newPassword: 'new-password-1', passkey: { flowId: 'flow', response: { id: 'cred' } } }));
  expect(post).toHaveBeenCalledWith('/users/@me/password/passkey-options');
});

test('a passkey from another address is not offered', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ passkeys: [elsewhere] });
  render(<ChangePassword />);
  await waitFor(() => expect(api.get).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: /use a passkey instead/ })).not.toBeInTheDocument();
});

test('says when the current password is wrong', async () => {
  vi.spyOn(api, 'get').mockResolvedValue({ passkeys: [] });
  vi.spyOn(api, 'put').mockRejectedValue(new ApiError(403, 'reauth_failed'));
  render(<ChangePassword />);
  fill('Current password', 'nope');
  fill('New password (8 characters or more)', 'new-password-1');
  fill('New password again', 'new-password-1');
  fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('That password or passkey is not right.');
});
