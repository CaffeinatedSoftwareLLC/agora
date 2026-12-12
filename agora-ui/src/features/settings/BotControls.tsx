import { useState } from 'react';
import { botApi, runtimeApi, ApiError } from '../../lib/api';
import type { Bot, RuntimeAccess } from '../../lib/api';
import { Button } from '../../components/ui/Button';

/** Pause or resume an account, and set whether it may run code. Shared by the list row and the agent detail. */
export function BotControls({ bot, serverId, onChanged, onError }: { bot: Bot; serverId: string; onChanged: () => void; onError: (message: string) => void }) {
  const [pausing, setPausing] = useState(false);
  const [savingAccess, setSavingAccess] = useState(false);
  const isPaused = !!bot.pausedAt;

  async function changeAccess(access: RuntimeAccess) {
    if (access === 'auto' && !confirm(`Let ${bot.username} run code without approval? Runs still execute in the sandbox with its limits.`)) return;
    setSavingAccess(true);
    onError('');
    try {
      await runtimeApi.setBotAccess(serverId, bot.id, access);
      onChanged();
    } catch (err) {
      onError(err instanceof ApiError ? err.code : 'Failed to update code run access');
    } finally {
      setSavingAccess(false);
    }
  }

  async function togglePause() {
    setPausing(true);
    onError('');
    try {
      if (isPaused) {
        await botApi.setPaused(serverId, bot.id, false);
      } else {
        const reason = prompt('Pause this bot? It will be read-only until resumed.\n\nReason (optional):');
        if (reason === null) return;
        await botApi.setPaused(serverId, bot.id, true, reason.trim() || undefined);
      }
      onChanged();
    } catch (err) {
      onError(err instanceof ApiError ? err.code : 'Failed to update pause state');
    } finally {
      setPausing(false);
    }
  }

  return (
    <>
      <label className="flex items-center gap-1 pr-3 text-xs text-text-muted" title="Whether this bot may run code in the sandbox">
        Code runs
        <select
          className="min-h-11 md:min-h-8 bg-surface border border-border rounded px-2 py-1 text-xs text-text"
          value={bot.runtimeAccess ?? 'none'}
          disabled={savingAccess}
          onChange={e => changeAccess(e.target.value as RuntimeAccess)}
          aria-label={`Code run access for ${bot.username}`}
        >
          <option value="none">Off</option>
          <option value="approval">Need approval</option>
          <option value="auto">Auto-run</option>
        </select>
      </label>
      <div className="pr-3">
        <Button variant="secondary" onClick={togglePause} loading={pausing}>
          {isPaused ? 'Resume' : 'Pause'}
        </Button>
      </div>
    </>
  );
}
