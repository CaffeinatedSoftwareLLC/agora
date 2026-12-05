import { startAuthentication } from '@simplewebauthn/browser';
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api } from './api';

/** Changing your own password (docs/account-password.md). */

export type Reauth = { password: string } | { passkey: true };

export const accountPasswordApi = {
  /** Set a new password. With a passkey, the browser asks for it first. */
  async change(newPassword: string, reauth: Reauth): Promise<{ changed: true }> {
    if ('password' in reauth) return api.put('/users/@me/password', { newPassword, password: reauth.password });
    const { flowId, options } = await api.post<{ flowId: string; options: PublicKeyCredentialRequestOptionsJSON }>(
      '/users/@me/password/passkey-options');
    const response = await startAuthentication({ optionsJSON: options });
    return api.put('/users/@me/password', { newPassword, passkey: { flowId, response } });
  },
};

/** A short message for a refused change; null when the person cancelled the passkey prompt. */
export function passwordErrorMessage(err: unknown): string | null {
  const name = (err as { name?: string } | null)?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') return null;
  const code = (err as { code?: string } | null)?.code;
  switch (code) {
    case 'reauth_failed': return 'That password or passkey is not right.';
    case 'challenge_invalid': return 'The request expired. Try again.';
    case 'too_many_attempts': return 'Too many attempts. Wait 15 minutes and try again.';
    case 'no_passkeys': return 'You have no passkey for this address. Use your current password.';
    case 'origin_not_allowed': return 'Passkeys are not enabled for this address. Use your current password.';
    default: return code ?? (err instanceof Error ? err.message : 'Something went wrong.');
  }
}
