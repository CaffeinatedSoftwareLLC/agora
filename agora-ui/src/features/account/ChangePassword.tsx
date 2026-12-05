import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { passkeyApi, passkeysSupported } from '../../lib/passkeys';
import { accountPasswordApi, passwordErrorMessage } from '../../lib/accountPassword';

/**
 * Settings → Account & security: set a new password. The current password confirms it, or a
 * passkey added on this address, for someone who signs in with a passkey and no longer knows
 * the password. A passkey only works on the address it was added on, so the password is what
 * signs you in on a new address.
 */
export function ChangePassword() {
  const host = typeof window !== 'undefined' ? window.location.hostname : '';
  const [canPasskey, setCanPasskey] = useState(false);
  const [usePasskey, setUsePasskey] = useState(false);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!passkeysSupported()) return;
    passkeyApi.list()
      .then(list => setCanPasskey(list.some(p => p.rpId === host)))
      .catch(() => setCanPasskey(false));
  }, [host]);

  const mismatch = again.length > 0 && next !== again;
  const ready = next.length >= 8 && next === again && (usePasskey || current.length > 0);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready) return;
    setError('');
    setDone(false);
    setSaving(true);
    try {
      await accountPasswordApi.change(next, usePasskey ? { passkey: true } : { password: current });
      setCurrent(''); setNext(''); setAgain('');
      setDone(true);
    } catch (err) {
      const message = passwordErrorMessage(err);
      if (message) setError(message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-labelledby="change-password-heading" className="flex flex-col gap-4">
      <div>
        <h2 id="change-password-heading" className="text-lg font-semibold">Password</h2>
        <p className="text-sm text-text-muted mt-1">
          Your password signs you in on any address this Agora is reached at. A passkey only works on the
          address it was added on. Changing the password signs you out on your other devices.
        </p>
      </div>
      <form onSubmit={submit} className="flex flex-col gap-3">
        {usePasskey ? (
          <p className="text-sm text-text-muted">Your browser will ask for one of your passkeys when you save.</p>
        ) : (
          <Input
            label="Current password"
            type="password"
            autoComplete="current-password"
            value={current}
            onChange={e => setCurrent(e.target.value)}
            maxLength={1024}
          />
        )}
        {canPasskey && (
          <button
            type="button"
            className="min-h-11 md:min-h-8 self-start text-sm text-accent hover:underline"
            onClick={() => { setUsePasskey(v => !v); setCurrent(''); setError(''); }}
          >
            {usePasskey ? 'Use my current password instead' : 'I don’t know it: use a passkey instead'}
          </button>
        )}
        <Input
          label="New password (8 characters or more)"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={e => setNext(e.target.value)}
          minLength={8}
          maxLength={1024}
        />
        <Input
          label="New password again"
          type="password"
          autoComplete="new-password"
          value={again}
          onChange={e => setAgain(e.target.value)}
          maxLength={1024}
        />
        {mismatch && <p className="text-sm text-danger">The two new passwords are not the same.</p>}
        <div>
          <Button type="submit" loading={saving} disabled={!ready}>Change password</Button>
        </div>
      </form>
      {done && <p role="status" className="text-sm text-text">Password changed. Your other devices are signed out.</p>}
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
    </section>
  );
}
