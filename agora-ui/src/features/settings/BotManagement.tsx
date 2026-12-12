import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { defaultRangeExtractor, useVirtualizer } from '@tanstack/react-virtual';
import { useServerStore } from '../../stores/serverStore';
import { botApi, ApiError } from '../../lib/api';
import type { Bot } from '../../lib/api';
import { Button } from '../../components/ui/Button';
import { CreateBotModal } from './CreateBotModal';
import { CreateAgentInviteModal } from './CreateAgentInviteModal';
import { BotControls } from './BotControls';
import { ChannelLoopGuardSection } from './ChannelLoopGuardSection';
import { BotDetailPanel } from './BotDetailPanel';


export function BotManagement() {
  const instanceServerId = useServerStore(s => s.instanceServerId);
  const [bots, setBots] = useState<Bot[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [permissionDenied, setPermissionDenied] = useState(false);
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);

  const fetchBots = useCallback(async (showLoading = true) => {
    if (!instanceServerId) return;
    if (showLoading) setLoading(true);
    setError('');
    try {
      const data = await botApi.list(instanceServerId);
      setBots(data);
      setPermissionDenied(false);
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        setPermissionDenied(true);
      } else {
        setError(err instanceof ApiError ? err.code : 'Failed to load bots');
      }
    } finally {
      setLoading(false);
    }
  }, [instanceServerId]);

  useEffect(() => { fetchBots(); }, [fetchBots]);

  // A refresh after a change keeps the list (and its scroll position) on screen
  const refresh = useCallback(() => { void fetchBots(false); }, [fetchBots]);
  const toggle = useCallback((botId: string) => setExpandedBotId(cur => (cur === botId ? null : botId)), []);

  // Newest first, so a bot you just created is at the top of a long list
  const sorted = useMemo(() => [...bots].sort((a, b) => b.createdAt.localeCompare(a.createdAt)), [bots]);
  const shown = useMemo(() => {
    const q = deferredQuery.trim().toLowerCase();
    return q ? sorted.filter(b => b.username.toLowerCase().includes(q)) : sorted;
  }, [sorted, deferredQuery]);

  if (!instanceServerId) return null;

  if (permissionDenied) {
    return (
      <div>
        <h2 className="text-xl font-bold text-text mb-4">Bot Management</h2>
        <p className="text-text-muted mb-4">You don't have permission to manage bots.</p>
        <Link to="/app" className="hidden min-h-11 items-center text-primary-text hover:underline sm:inline-flex md:min-h-8">Back to chat</Link>
      </div>
    );
  }

  if (loading) {
    return <p className="text-text-muted">Loading bots...</p>;
  }

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3 mb-6">
        <h2 className="text-xl font-bold text-text">Bot Management</h2>
        <div className="flex gap-2">
          <Button onClick={() => setShowInvite(true)}>Invite Agent</Button>
          <Button variant="secondary" onClick={() => setShowCreateBot(true)}>Create Bot</Button>
        </div>
      </div>

      {error && <p className="text-danger text-sm mb-4">{error}</p>}

      <ChannelLoopGuardSection serverId={instanceServerId} />

      {bots.length === 0 ? (
        <p className="text-text-muted">No bots yet. Create one to get started.</p>
      ) : (
        <section>
          <div className="flex flex-wrap items-center gap-3 mb-2">
            <input
              type="search"
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search bots"
              aria-label="Search bots"
              className="min-h-11 md:min-h-9 w-full max-w-xs px-3 py-1.5 rounded border border-border bg-surface text-text placeholder:text-text-muted/70 text-sm"
            />
            <span className="text-text-muted text-xs" aria-live="polite">
              {shown.length === bots.length ? `${bots.length} bots` : `${shown.length} of ${bots.length} bots`}
            </span>
          </div>
          {shown.length === 0 ? (
            <p className="text-text-muted text-sm">No bots match “{deferredQuery.trim()}”.</p>
          ) : (
            <BotList
              bots={shown}
              serverId={instanceServerId}
              expandedBotId={expandedBotId}
              onToggle={toggle}
              onChanged={refresh}
            />
          )}
        </section>
      )}

      <CreateBotModal
        serverId={instanceServerId}
        isOpen={showCreateBot}
        onClose={() => setShowCreateBot(false)}
        onCreated={refresh}
      />
      {showInvite && <CreateAgentInviteModal serverId={instanceServerId} onClose={() => setShowInvite(false)} onCreated={refresh} />}
    </div>
  );
}

// ─── Bot List (virtualized) ───────────────────────────────────────────────

/** Rendering every bot stalled the page at about 1,800 bots (#241): only the rows in view are mounted. */
function BotList({
  bots,
  serverId,
  expandedBotId,
  onToggle,
  onChanged,
}: {
  bots: Bot[];
  serverId: string;
  expandedBotId: string | null;
  onToggle: (botId: string) => void;
  onChanged: () => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const expandedIndex = expandedBotId ? bots.findIndex(b => b.id === expandedBotId) : -1;
  // This component is not compiled by the React Compiler; the virtualizer is read during render only
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: bots.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 60,
    overscan: 8,
    getItemKey: index => bots[index].id,
    // The open bot stays mounted while scrolled away, so its panel (a half-made token, an error) survives
    rangeExtractor: range => {
      const indexes = defaultRangeExtractor(range);
      return expandedIndex < 0 || indexes.includes(expandedIndex) ? indexes : [...indexes, expandedIndex].sort((a, b) => a - b);
    },
  });

  return (
    <div ref={scrollRef} data-testid="bot-list" className="max-h-[70vh] overflow-y-auto overscroll-contain">
      <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map(item => {
          const bot = bots[item.index];
          return (
            <div
              key={item.key}
              data-index={item.index}
              ref={virtualizer.measureElement}
              className="absolute left-0 top-0 w-full pb-2"
              style={{ transform: `translateY(${item.start}px)` }}
            >
              <BotRow
                bot={bot}
                serverId={serverId}
                isExpanded={expandedBotId === bot.id}
                onToggle={onToggle}
                onChanged={onChanged}
              />
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ─── Bot Row (expandable) ─────────────────────────────────────────────────

// Memoized with stable callbacks: opening one bot re-renders that row, not the whole list
const BotRow = memo(function BotRow({
  bot,
  serverId,
  isExpanded,
  onToggle,
  onChanged,
}: {
  bot: Bot;
  serverId: string;
  isExpanded: boolean;
  onToggle: (botId: string) => void;
  onChanged: () => void;
}) {
  const [pauseError, setPauseError] = useState('');
  const isPaused = !!bot.pausedAt;
  return (
    <div className="border border-border rounded-lg overflow-hidden">
      <div className="flex items-center hover:bg-surface-hover">
      <button
        onClick={() => onToggle(bot.id)}
        aria-expanded={isExpanded}
        className="min-h-11 flex-1 flex items-center justify-between px-4 py-3 text-left"
      >
        <div>
          <span className="text-text font-medium">{bot.username}</span>
          {isPaused && (
            <span
              className="ml-2 inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-semibold leading-none bg-warn/20 text-warn"
              title={bot.pausedReason ? `Paused: ${bot.pausedReason}` : 'Paused'}
            >
              PAUSED
            </span>
          )}
          <span className="text-text-muted text-xs ml-2">
            {new Date(bot.createdAt).toLocaleDateString()}
          </span>
          {pauseError && <span className="text-danger text-xs ml-2">{pauseError}</span>}
        </div>
        <svg
          className="h-4 w-4 text-text-muted transition-transform"
          style={{ transform: isExpanded ? 'rotate(180deg)' : 'rotate(0deg)' }}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth="2"
        >
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      <BotControls bot={bot} serverId={serverId} onChanged={onChanged} onError={setPauseError} />
      </div>
      {isExpanded && (
        <BotDetailPanel botId={bot.id} serverId={serverId} onDeleted={onChanged} />
      )}
    </div>
  );
});


export { ChannelLoopGuardSection } from './ChannelLoopGuardSection';
export { BotControls } from './BotControls';
export { BotDetailPanel } from './BotDetailPanel';
