/**
 * Agent hosts and agents (docs/planning/agent-sessions-wbs.md, S6). The owner registers the
 * machine that runs agents (a host) and creates agents on it; members then use /start in a
 * channel. Tokens are shown once and go into the host's config file, never into a channel.
 */

import { useCallback, useEffect, useState } from 'react';
import { useServerStore } from '../../stores/serverStore';
import { api, serverApi } from '../../lib/api';
import type { Channel } from '../../lib/contracts/server';
import { Button } from '../../components/ui/Button';
import { NotAffiliated } from '../../components/ui/NotAffiliated';
import { useAuthStore } from '../../stores/authStore';
import { BoxesSection } from '../boxes/BoxesSection';
import { EFFORTS, errorText, input, type Host, type Profile } from './agentSettingsShared';
import { HostsSection } from './HostsSection';
import { ProfileRow } from './ProfileRow';
import type { PlanConnection } from './ChatGPTPlanConnect';
import { SessionModeControl } from './SessionModeControl';

export { HostsSection, ProfileRow, SessionModeControl };
export type { Host, Profile };

export function OnceToken({ label, token, onDone }: { label: string; token: string; onDone: () => void }) {
  return (
    <div className="mb-4 rounded border border-primary/50 bg-primary/10 p-3 text-sm">
      <p className="mb-2 text-text">{label} It is shown only now; put it in the host's config file.</p>
      <code className="block break-all rounded bg-bg p-2 font-mono text-xs text-text select-all">{token}</code>
      <div className="mt-2 flex gap-2">
        <Button variant="secondary" onClick={() => { void navigator.clipboard?.writeText(token); }}>Copy</Button>
        <Button variant="secondary" onClick={onDone}>Done</Button>
      </div>
    </div>
  );
}

export function AgentSessionsSettings() {
  const serverId = useServerStore(s => s.instanceServerId);
  const ownerId = useServerStore(s => (serverId ? s.servers.get(serverId)?.ownerId : undefined));
  const userId = useAuthStore(s => s.user?.id);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [profiles, setProfiles] = useState<Profile[]>([]);
  const [channels, setChannels] = useState<Channel[]>([]);
  const [plans, setPlans] = useState<PlanConnection[]>([]);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ label: string; token: string } | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const load = useCallback(() => setReloadKey(k => k + 1), []);

  useEffect(() => {
    if (!serverId) return;
    let cancelled = false;
    Promise.all([
      api.get<Host[]>(`/servers/${serverId}/agent-hosts`),
      api.get<Profile[]>(`/servers/${serverId}/agent-profiles`),
      serverApi.getChannels(serverId),
      // ChatGPT plan connections; an older server without them just shows none
      api.get<PlanConnection[]>(`/servers/${serverId}/agent-plans`).catch(() => [] as PlanConnection[]),
    ]).then(([h, p, c, pl]) => {
      if (cancelled) return;
      setHosts(h);
      setProfiles(p);
      setPlans(pl);
      setChannels(c.filter(ch => ch.channelType === 3));
      setError('');
    }).catch(err => { if (!cancelled) setError(errorText(err)); });
    return () => { cancelled = true; };
  }, [serverId, reloadKey]);

  if (!serverId) return null;
  // Box hosts are managed with their box; agents are created on machine hosts here
  const machineHosts = hosts.filter(h => h.kind !== 'box');
  const activeHosts = machineHosts.filter(h => !h.revokedAt);
  const isOwner = !!userId && !!ownerId && userId.trim() === ownerId.trim();

  return (
    <div className="max-w-3xl">
      <h2 className="text-xl font-bold text-text mb-2">Agents</h2>
      <p className="text-text-muted text-sm mb-6">
        An agent host runs on the machine with your agent CLIs and wakes agents when they are addressed. Create a host,
        put its token in the host's config, then create agents on it. In a channel, <code>/start &lt;agent&gt;</code> starts a session.
      </p>
      {error && <p className="text-danger text-sm mb-4">{error}</p>}
      {secret && <OnceToken label={secret.label} token={secret.token} onDone={() => setSecret(null)} />}

      <p className="text-text-muted text-xs mb-6">
        Each agent runs its CLI on your own login (<em>subscription</em>) or on an API key, as set in the host's config.
        Personal subscriptions are for one person, so only you and your own agents can wake a subscription agent; give
        agents that other members wake an API key. A Codex agent can also run on a ChatGPT plan through Sign in with
        ChatGPT; only the person who connected their plan, and their own agents, can wake it. See docs/provider-terms.md
        and docs/codex-chatgpt-plan.md.
      </p>

      <SubscriptionWakesSection serverId={serverId} isOwner={isOwner} />
      <BoxesSection serverId={serverId} channels={channels} isOwner={isOwner} />
      <HostsSection serverId={serverId} hosts={machineHosts} onChange={load} onToken={setSecret} onError={setError} />
      <AgentsSection serverId={serverId} hosts={activeHosts} allHosts={hosts} profiles={profiles} channels={channels} plans={plans}
        onChange={load} onToken={setSecret} onError={setError} />
      <NotAffiliated className="mt-8" />
    </div>
  );
}

export type SubscriptionWakes = 'owner_bots' | 'owner_only';

const WAKE_OPTIONS: { value: SubscriptionWakes; label: string; detail: string }[] = [
  { value: 'owner_bots', label: 'You and your own agents',
    detail: "Your own bots wake your subscription agents as you would, like several CLIs you opened yourself: your terminals on your own tokens, and runs only you can wake. Other people, their bots, model agents and API-key agents' runs never do." },
  { value: 'owner_only', label: 'Only you',
    detail: 'Stricter: agents only answer you, not your other agents.' },
];

/**
 * Who besides the plan owner wakes subscription and ChatGPT-plan agents (servers.subscription_wakes,
 * docs/provider-terms.md "Owner bots"). Everyone sees it; only the server owner changes it.
 */
export function SubscriptionWakesSection({ serverId, isOwner }: { serverId: string; isOwner: boolean }) {
  const [value, setValue] = useState<SubscriptionWakes | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    // An older server without the setting: the section stays hidden
    api.get<{ subscriptionWakes: SubscriptionWakes }>(`/servers/${serverId}/agent-settings`)
      .then(r => { if (!cancelled) setValue(r.subscriptionWakes); })
      .catch(() => { if (!cancelled) setValue(null); });
    return () => { cancelled = true; };
  }, [serverId]);

  if (!value) return null;
  const choose = async (next: SubscriptionWakes) => {
    if (next === value) return;
    setBusy(true);
    setError('');
    try {
      const r = await api.patch<{ subscriptionWakes: SubscriptionWakes }>(`/servers/${serverId}/agent-settings`, { subscriptionWakes: next });
      setValue(r.subscriptionWakes);
    } catch (err) { setError(errorText(err)); }
    finally { setBusy(false); }
  };

  return (
    <section className="mb-8">
      <h3 className="text-lg font-semibold text-text mb-1">Who can wake subscription agents</h3>
      <p className="text-text-muted text-xs mb-2">Other people and their bots never can: a personal subscription is for one person.</p>
      <div role="radiogroup" aria-label="Who can wake subscription agents" className="flex flex-col gap-1">
        {WAKE_OPTIONS.map(o => (
          <label key={o.value} className="flex min-h-11 md:min-h-8 items-start gap-2 text-sm text-text">
            <input type="radio" name="subscription-wakes" className="mt-1" value={o.value} checked={value === o.value}
              disabled={!isOwner || busy} onChange={() => void choose(o.value)} />
            <span>{o.label} <span className="text-xs text-text-muted">{o.detail}</span></span>
          </label>
        ))}
      </div>
      {!isOwner && <p className="mt-1 text-xs text-text-muted">Only the server owner can change this.</p>}
      {error && <p className="mt-1 text-danger text-sm">{error}</p>}
    </section>
  );
}

/** The Create agent form: an agent on one of the owner's machines (unboxed). Shown on Add an agent. */
export function CreateAgentForm({ serverId, hosts, channels, onChange, onToken, onError }: {
  serverId: string; hosts: Host[]; channels: Channel[]; onChange: () => void;
  onToken: (s: { label: string; token: string }) => void; onError: (e: string) => void;
}) {
  const [form, setForm] = useState({ name: '', adapter: 'codex', hostId: '', workdirAlias: 'agora', workspaceId: 'primary', model: '', effort: 'high', channelId: '' });
  // A profile on a machine host runs unboxed; the owner confirms that (docs/agent-boxes.md §10)
  const [unboxedAck, setUnboxedAck] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm(f => ({ ...f, [k]: e.target.value }));
  const hostId = form.hostId || hosts[0]?.id || '';
  // opencode and omp run on an OpenRouter key, with a named model
  const opencode = form.adapter === 'opencode' || form.adapter === 'omp';

  const create = async () => {
    try {
      const res = await api.post<{ bot: { username: string }; token: string }>(`/servers/${serverId}/agents`, {
        name: form.name.trim().toLowerCase(), adapter: form.adapter, hostId, workdirAlias: form.workdirAlias.trim(),
        workspaceId: form.workspaceId.trim().toLowerCase(), hostModeAck: true,
        ...(form.model.trim() ? { model: form.model.trim() } : {}),
        ...(form.effort ? { effort: form.effort } : {}),
        ...(form.channelId ? { channelId: form.channelId } : {}),
      });
      setForm(f => ({ ...f, name: '' }));
      setUnboxedAck(false);
      onToken({ label: `Bot token for agent "${res.bot.username}".`, token: res.token });
      onChange();
    } catch (err) { onError(errorText(err)); }
  };

  return (
      <div className="rounded border border-border bg-surface p-3">
        <h4 className="mb-2 text-sm font-semibold text-text">Create agent</h4>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-sm">
          <label className="flex flex-col gap-1 text-text-muted">Name (what you type after /start)
            <input className={input} value={form.name} maxLength={32} placeholder="codex" onChange={set('name')} />
          </label>
          <label className="flex flex-col gap-1 text-text-muted">CLI
            <select className={input} value={form.adapter} onChange={set('adapter')}>
              <option value="codex">Codex</option>
              <option value="claude">Claude Code</option>
              {/* The host runs it over ACP (gemini --acp) and only with an API key */}
              <option value="gemini">Gemini CLI (ACP, API key)</option>
              {/* opencode acp on an OpenRouter key: any OpenRouter model, one model per agent */}
              <option value="opencode">opencode (ACP, OpenRouter key)</option>
              {/* omp acp on an OpenRouter key only; every write, command and Agora tool asks on a machine */}
              <option value="omp">oh-my-pi (ACP, OpenRouter key)</option>
              {/* devin acp on the owner's own Devin login; only the owner can wake it */}
              <option value="devin">Devin (ACP, your Devin login)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1 text-text-muted">Host
            <select className={input} value={hostId} onChange={set('hostId')}>
              {hosts.map(h => <option key={h.id} value={h.id}>{h.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1 text-text-muted">Workdir alias (mapped to a folder in the host config)
            <input className={input} value={form.workdirAlias} maxLength={64} onChange={set('workdirAlias')} />
          </label>
          <label className="flex flex-col gap-1 text-text-muted">{opencode ? 'OpenRouter model ID (required)' : 'Model (optional)'}
            <input className={input} value={form.model} maxLength={64} placeholder={opencode ? 'qwen/qwen3-coder' : 'gpt-6.1-sol'} onChange={set('model')} />
          </label>
          <label className="flex flex-col gap-1 text-text-muted">Workspace ID (same repository = same ID across hosts)
            <input className={input} value={form.workspaceId} maxLength={64} onChange={set('workspaceId')} />
          </label>
          <label className="flex flex-col gap-1 text-text-muted">Effort
            <select className={input} value={form.effort} onChange={set('effort')}>
              {EFFORTS.map(e => <option key={e} value={e}>{e || 'CLI default'}</option>)}
            </select>
          </label>
          <label className="sm:col-span-2 flex flex-col gap-1 text-text-muted">Add to channel (optional)
            <select className={input} value={form.channelId} onChange={set('channelId')}>
              <option value="">None</option>
              {channels.map(c => <option key={c.id} value={c.id}>#{c.name}</option>)}
            </select>
          </label>
        </div>
        <label className="mt-3 flex min-h-11 md:min-h-8 items-start gap-2 text-sm text-text">
          <input type="checkbox" className="mt-1" checked={unboxedAck} onChange={e => setUnboxedAck(e.target.checked)} />
          <span>Run unboxed on this machine (it can read and change your files). <span className="text-text-muted">Only you can wake an unboxed agent. For anything that doesn&apos;t need this machine, create a box instead.</span></span>
        </label>
        <div className="mt-3">
          <Button onClick={() => void create()} disabled={!unboxedAck || !/^[a-z0-9][a-z0-9_-]*$/i.test(form.name.trim()) || !form.workdirAlias.trim() || (opencode && !form.model.trim())}>
            Create agent
          </Button>
        </div>
      </div>
  );
}

function AgentsSection({ serverId, hosts, allHosts, profiles, channels, plans, onChange, onToken, onError }: {
  serverId: string; hosts: Host[]; allHosts: Host[]; profiles: Profile[]; channels: Channel[]; plans: PlanConnection[]; onChange: () => void;
  onToken: (s: { label: string; token: string }) => void; onError: (e: string) => void;
}) {
  return (
    <section>
      <h3 className="text-lg font-semibold text-text mb-3">Agents</h3>
      <ul className="mb-4 flex flex-col gap-2">
        {profiles.length === 0 && <li className="text-text-muted text-sm">No agents yet.</li>}
        {profiles.map(p => (
          <ProfileRow key={p.id} serverId={serverId} profile={p} host={allHosts.find(h => h.id === p.hostId && !h.revokedAt)} plan={plans.find(x => x.profileId === p.id)}
            onChange={onChange} onError={onError} />
        ))}
      </ul>

      {hosts.length === 0 ? (
        <p className="text-text-muted text-sm">Create a host first.</p>
      ) : (
        <CreateAgentForm serverId={serverId} hosts={hosts} channels={channels} onChange={onChange} onToken={onToken} onError={onError} />
      )}
    </section>
  );
}
