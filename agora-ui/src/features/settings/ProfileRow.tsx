import { useState } from 'react';
import { api } from '../../lib/api';
import { Button } from '../../components/ui/Button';
import { authLabel, validLimit } from '../agents/agentSessions';
import { LimitRow } from './LimitRow';
import { ChatGPTPlanConnect, type PlanConnection } from './ChatGPTPlanConnect';
import { BoxModeBadge } from '../boxes/BoxModeBadge';
import { ToolPermissions } from './ToolPermissions';
import { EFFORTS, errorText, input, type Host, type Profile } from './agentSettingsShared';

/** A limit as its field's text: null stays null ("no limit"). */
const limitText = (n: number | null) => n === null ? null : String(n);
/** A limit field is fine when it is "no limit" or a positive whole number; nothing caps the number. */
const limitOk = (text: string | null) => text === null || validLimit(text);
/** The limits a profile has, for its summary line. */
function limitSummary(p: Pick<Profile, 'wakeBudget' | 'tokenBudget' | 'runTimeoutSec'>): string {
  const set = [
    p.wakeBudget !== null ? `${p.wakeBudget.toLocaleString('en-US')} wakes per session` : null,
    p.tokenBudget !== null ? `${p.tokenBudget.toLocaleString('en-US')} tokens per session` : null,
    p.runTimeoutSec !== null ? `${Math.round(p.runTimeoutSec / 60).toLocaleString('en-US')} min per run` : null,
  ].filter(Boolean);
  return set.length ? set.join(' · ') : 'no limits';
}


export function ProfileRow({ serverId, profile, host, plan, onChange, onError }: {
  serverId: string; profile: Profile; host: Host | undefined; plan?: PlanConnection; onChange: () => void; onError: (e: string) => void;
}) {
  const [model, setModel] = useState(profile.model ?? '');
  const [effort, setEffort] = useState(profile.effort ?? '');
  const [workspaceId, setWorkspaceId] = useState(profile.workspaceId ?? 'primary');
  // Each limit: null is "no limit", else the field's text
  const [wakeBudget, setWakeBudget] = useState(limitText(profile.wakeBudget));
  const validWakeBudget = limitOk(wakeBudget);
  const [tokenBudget, setTokenBudget] = useState(limitText(profile.tokenBudget));
  const validTokenBudget = limitOk(tokenBudget);
  // The host stops a run after this long (agent_profiles.run_timeout_sec, in seconds); shown in minutes
  const savedMinutes = profile.runTimeoutSec === null ? null : String(Math.round(profile.runTimeoutSec / 60));
  const [runMinutes, setRunMinutes] = useState(savedMinutes);
  const validRunMinutes = limitOk(runMinutes) && (runMinutes === null || Number.isSafeInteger(Number(runMinutes) * 60));
  const dirty = model !== (profile.model ?? '') || effort !== (profile.effort ?? '') || workspaceId !== (profile.workspaceId ?? 'primary')
    || wakeBudget !== limitText(profile.wakeBudget) || tokenBudget !== limitText(profile.tokenBudget) || runMinutes !== savedMinutes;
  // opencode's own default is an OpenCode Zen model, so an opencode (or omp) agent always names one
  const opencode = profile.adapter === 'opencode' || profile.adapter === 'omp';
  const boxed = !!profile.boxed;
  const validModel = boxed || !opencode || !!model.trim();

  const save = async () => {
    try {
      if (!validWakeBudget || !validTokenBudget || !validRunMinutes || !validModel) return;
      // A box's profile takes only its session limits here; the rest is in the box's settings
      await api.patch(`/servers/${serverId}/agent-profiles/${profile.id}`, {
        ...(boxed ? {} : { model: model.trim() || null, effort: effort || null, workspaceId: workspaceId.trim().toLowerCase() }),
        wakeBudget: wakeBudget === null ? null : Number(wakeBudget), tokenBudget: tokenBudget === null ? null : Number(tokenBudget),
        // Only when changed: a limit that isn't whole minutes stays as it is
        ...(runMinutes !== savedMinutes ? { runTimeoutSec: runMinutes === null ? null : Number(runMinutes) * 60 } : {}) });
      onChange();
    } catch (err) { onError(errorText(err)); }
  };
  const remove = async () => {
    if (!confirm(`Delete agent profile "${profile.name}"? Its bot stays; end its sessions first.`)) return;
    try { await api.delete(`/servers/${serverId}/agent-profiles/${profile.id}`); onChange(); } catch (err) { onError(errorText(err)); }
  };

  return (
    <li className="rounded border border-border bg-surface px-3 py-2 text-sm">
      <div className="flex items-center justify-between">
        <span className="text-text">
          <span className="font-medium">{profile.name}</span>
          <BoxModeBadge profile={profile} className="ml-2" />
          <span className="ml-2 text-xs text-text-muted">
            {profile.adapter} · {host?.name ?? 'revoked host'} · workdir {profile.workdirAlias} · {limitSummary(profile)}
          </span>
          <AuthBadge profile={profile} />
        </span>
        <button className="min-h-11 md:min-h-8 px-2 text-xs text-danger hover:underline" onClick={() => void remove()}>Delete</button>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        {!boxed && <>
          <label className="flex flex-col text-xs text-text-muted">Workspace ID (end sessions before changing)
            <input className={input} value={workspaceId} maxLength={64} onChange={e => setWorkspaceId(e.target.value)} />
          </label>
          <input className={input} value={model} placeholder={opencode ? 'OpenRouter model ID (required)' : 'model (CLI default)'} maxLength={64}
            aria-label={`Model for ${profile.name}`} onChange={e => setModel(e.target.value)} />
          <select className={input} value={effort} onChange={e => setEffort(e.target.value)}>
            {EFFORTS.map(e => <option key={e} value={e}>{e || 'CLI default'}</option>)}
          </select>
        </>}
      </div>
      <section className="mt-2" aria-label={`Limits for ${profile.name}`}>
        <h4 className="text-xs font-semibold uppercase tracking-wide text-text-muted">Limits (optional)</h4>
        <LimitRow label="Wakes per session" unit="wakes" name={`Wakes per session for ${profile.name}`} value={wakeBudget} onChange={setWakeBudget} invalid={!validWakeBudget}
          hint="Shelves a session after this many wakes. A wake is one run the agent starts to handle new messages." />
        <LimitRow label="Tokens per session" unit="tokens" name={`Tokens per session for ${profile.name}`} value={tokenBudget} onChange={setTokenBudget} invalid={!validTokenBudget}
          hint="Shelves a session once it and its subtasks have used this many tokens. Claude counts cached context, so long runs use millions." />
        <LimitRow label="Time per run" unit="minutes" name={`Time per run for ${profile.name}`} value={runMinutes} onChange={setRunMinutes} invalid={!validRunMinutes}
          hint="Stops a single run after this long. With no limit a run ends when the agent finishes or you end its session." />
        <p className="mt-1 text-xs text-text-muted">
          A change applies to this agent's existing sessions at once. A session a limit already stopped stays shelved until you resume it.
        </p>
      </section>
      <label className="mt-2 flex min-h-11 items-start gap-2 text-sm text-text" data-testid={`live-output-${profile.name}`}>
        <input type="checkbox" className="mt-1" aria-label={`Show live output for ${profile.name}`} checked={profile.showLiveOutput !== false}
          onChange={e => void (async () => {
            try { await api.patch(`/servers/${serverId}/agent-profiles/${profile.id}`, { showLiveOutput: e.target.checked }); onChange(); }
            catch (err) { onError(errorText(err)); }
          })()} />
        <span>Show live output
          <span className="block text-xs text-text-muted">While this agent works, people in the channel see its text as it is written and its steps (reading a file, running a command). Its reasoning, file contents and command output are never shown. Turn it off to see nothing until its final post.</span>
        </span>
      </label>
      {dirty && (
        <div className="mt-2">
          <Button variant="secondary" disabled={!validWakeBudget || !validTokenBudget || !validRunMinutes || !validModel} onClick={() => void save()}>Save</Button>
        </div>
      )}
      {/* A box logs its CLI in from its Boxes entry instead */}
      {profile.adapter === 'codex' && host && host.kind !== 'box' && !profile.boxed && (
        <ChatGPTPlanConnect serverId={serverId} profileId={profile.id} hostName={host.name} plan={plan}
          siwcMode={profile.authMode === 'siwc'} onChange={onChange} />
      )}
      <ToolPermissions serverId={serverId} profile={profile} onChange={onChange} onError={onError} />
    </li>
  );
}

/** How the agent's CLI signs in, as its host reported it (docs/provider-terms.md). */
function AuthBadge({ profile }: { profile: Profile }) {
  const mode = profile.authMode ?? 'subscription';
  const tone = mode === 'api_key' ? 'bg-online/20 text-online' : 'bg-warn/20 text-warn';
  const detail = !profile.authReportedAt
    ? 'not reported by its host yet, so treated as a subscription'
    : mode === 'api_key' ? `key from ${profile.apiKeyEnv}`
    : mode === 'siwc' ? (profile.planOwnerId ? 'only the person who connected their plan can wake it' : 'no ChatGPT plan connected yet')
    : 'only you can wake it';
  return (
    <span className="mt-1 flex flex-wrap items-center gap-2 text-xs text-text-muted" data-testid={`auth-${profile.name}`}>
      <span className={`rounded px-1.5 py-0.5 font-semibold leading-none ${tone}`}>{authLabel(mode, profile.runApproval)}</span>
      {detail}
    </span>
  );
}
