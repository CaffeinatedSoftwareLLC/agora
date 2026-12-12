import { useState } from 'react';
import { api, ApiError } from '../../lib/api';
import { ADAPTER_LABEL, adapterLive } from '../boxes/boxRules';
import { errorText, type Profile } from './agentSettingsShared';

/**
 * How a boxed agent runs, for a harness that has a live terminal mode: per-wake runs or a live terminal. Owner only (the server
 * refuses anyone else). The server refuses a switch while a hosted session of the profile is live;
 * the reason, with the channels to /end it in, shows right under the control.
 */
export function SessionModeControl({ serverId, profile, onChange }: { serverId: string; profile: Profile; onChange: () => void }) {
  const [refusal, setRefusal] = useState('');
  const live = adapterLive(profile.adapter);
  if (!profile.boxed || !live) return null;
  const label = ADAPTER_LABEL[profile.adapter] ?? profile.adapter;
  const liveDetail = 'Its normal interactive CLI runs in a terminal in its box, and you can watch it and type into it from the web. '
    + (live.delivery === 'mcp' ? 'Chat messages reach it as Channel pushes. ' : `Chat messages are handed to ${label} through its own local API; nothing is typed into the terminal. `)
    + (live.tokens ? 'Its token use is counted in this mode too. ' : 'Token budgets need per-wake runs: tokens are not measured in this mode. ')
    + 'Task-card and subtask work of this agent still runs as per-wake runs, in its own worktree session, with the budgets above.'
    + (profile.adapter === 'claude' ? ' The Channel is a research preview Anthropic may change.' : '');
  const choose = async (value: 'runs' | 'live') => {
    setRefusal('');
    try { await api.patch(`/servers/${serverId}/agent-profiles/${profile.id}`, { sessionMode: value }); onChange(); }
    catch (err) {
      if (err instanceof ApiError && err.code === 'end_sessions_before_changing_mode') {
        const said = (err.body as { message?: unknown } | undefined)?.message;
        setRefusal(typeof said === 'string' ? said : `End its session first (/end ${profile.name}), then change how it works.`);
      } else if (err instanceof ApiError && (err.code === 'live_terminal_not_supported' || err.code === 'live_terminal_boxed_claude_only')) {
        // The server's own sentence names the harness; a server from before it sent only the old code
        const said = (err.body as { message?: unknown } | undefined)?.message;
        setRefusal(typeof said === 'string' && said ? said : `${label} has no live terminal mode on this server.`);
      } else setRefusal(errorText(err));
    }
  };
  return (
    <fieldset className="mt-3 text-sm text-text" data-testid={`session-mode-${profile.name}`}>
      <legend className="text-xs font-semibold uppercase tracking-wide text-text-muted">How it works</legend>
      {([
        ['runs', 'Per-wake runs', 'A fresh headless process for each wake. Token and run-time budgets apply.'],
        ['live', 'Live terminal', liveDetail],
      ] as const).map(([value, label, detail]) => (
        <label key={value} className="flex min-h-11 items-start gap-2">
          <input type="radio" className="mt-1" name={`session-mode-${profile.id}`} aria-label={`${label} for ${profile.name}`}
            checked={(profile.sessionMode ?? 'runs') === value} onChange={() => void choose(value)} />
          <span>{label}<span className="block text-xs text-text-muted">{detail}</span></span>
        </label>
      ))}
      {refusal && <p className="text-sm text-danger" role="alert" data-testid={`session-mode-error-${profile.name}`}>{refusal}</p>}
    </fieldset>
  );
}

