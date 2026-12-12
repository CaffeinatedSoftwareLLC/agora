import { useState } from 'react';
import { api } from '../../lib/api';
import { Button } from '../../components/ui/Button';
import { errorText, input, type Host } from './agentSettingsShared';

export function HostsSection({ serverId, hosts, onChange, onToken, onError, title = 'Hosts' }: {
  serverId: string; hosts: Host[]; title?: string; onChange: () => void;
  onToken: (s: { label: string; token: string }) => void; onError: (e: string) => void;
}) {
  const [name, setName] = useState('');
  const create = async () => {
    try {
      const res = await api.post<{ host: Host; token: string }>(`/servers/${serverId}/agent-hosts`, { name: name.trim() });
      setName('');
      onToken({ label: `Host token for "${res.host.name}".`, token: res.token });
      onChange();
    } catch (err) { onError(errorText(err)); }
  };
  const revoke = async (h: Host) => {
    if (!confirm(`Revoke host "${h.name}"? Its token stops working at once and its agents stop waking.`)) return;
    try { await api.delete(`/servers/${serverId}/agent-hosts/${h.id}`); onChange(); } catch (err) { onError(errorText(err)); }
  };
  return (
    <section className="mb-8">
      <h3 className="text-sm font-semibold text-text mb-2">{title}</h3>
      <ul className="mb-3 flex flex-col gap-1">
        {hosts.length === 0 && <li className="text-text-muted text-sm">No hosts yet.</li>}
        {hosts.map(h => (
          <li key={h.id} className="flex items-center justify-between rounded border border-border bg-surface px-3 py-2 text-sm">
            <span className={h.revokedAt ? 'text-text-muted line-through' : 'text-text'}>
              {h.name}
              <span className="ml-2 text-xs text-text-muted">
                {h.revokedAt ? 'revoked' : h.lastSeenAt ? `last seen ${new Date(h.lastSeenAt).toLocaleString()}` : 'never connected'}
              </span>
            </span>
            {!h.revokedAt && <button className="min-h-11 md:min-h-8 px-2 text-xs text-danger hover:underline" onClick={() => void revoke(h)}>Revoke</button>}
          </li>
        ))}
      </ul>
      <div className="flex gap-2">
        <input className={input} placeholder="Host name, e.g. my-pc" value={name} maxLength={64} onChange={e => setName(e.target.value)} />
        <Button onClick={() => void create()} disabled={!name.trim()}>Create host</Button>
      </div>
    </section>
  );
}
