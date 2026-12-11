import { useEffect, useRef, useState } from 'react';
import { botApi, serverApi, ApiError } from '../../lib/api';
import type { Channel } from '../../lib/contracts/server';
import { useChannelStore } from '../../stores/channelStore';

type GuardField = 'maxBotHops' | 'maxThreadBotHops';
type Limits = Record<GuardField, number>;
/** The limit a guard gets when it is switched on with no earlier value to restore. */
const GUARD_DEFAULT: Limits = { maxBotHops: 4, maxThreadBotHops: 4 };

/**
 * Both loop guards per channel (#23): the channel guard (top-level bot messages in a row)
 * and the thread guard (bot replies in a row inside one thread). Each has an on/off switch and is
 * off unless someone turns it on. Here off is 0; the API says null ("no limit").
 */
export function ChannelLoopGuardSection({ serverId }: { serverId: string }) {
  const [channels, setChannels] = useState<Channel[]>([]);
  // Limits as loaded or last confirmed by a save here
  const [loaded, setLoaded] = useState<Record<string, Limits>>({});
  // Edits not yet confirmed by the server, by `${channelId}:${field}`
  const [dirty, setDirty] = useState<Record<string, number>>({});
  const [saving, setSaving] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');
  // A change made elsewhere (a notice's Raise limit or Turn off) arrives as ChannelBotConfig
  const live = useChannelStore(s => s.channels);
  const pending = useRef<Record<string, { timer: ReturnType<typeof setTimeout>; value: number }>>({});
  // Saves of one field go out one at a time, in order, so the last change made wins
  const queues = useRef<Record<string, Promise<void>>>({});
  // The last limit above 0, restored when a guard is switched back on
  const lastOn = useRef<Record<string, number>>({});
  const mounted = useRef(true);

  useEffect(() => {
    serverApi.getChannels(serverId).then((chs) => {
      const textChannels = chs.filter(c => c.channelType === 3);
      setChannels(textChannels);
      const initial: Record<string, Limits> = {};
      for (const ch of textChannels) {
        initial[ch.id] = { maxBotHops: ch.maxBotHops ?? 0, maxThreadBotHops: ch.maxThreadBotHops ?? 0 };
      }
      setLoaded(initial);
    }).catch(() => setError('Failed to load channels'));
  }, [serverId]);

  // enqueue only touches refs and state setters, so the first render's copy stays valid for the unmount flush
  const enqueueOnLeave = useRef(enqueue);

  // Leaving the page sends a change still waiting out its debounce instead of dropping it,
  // behind any save of that field still in flight so the older one cannot land last
  useEffect(() => {
    mounted.current = true;
    const waiting = pending.current;
    const flush = enqueueOnLeave.current;
    return () => {
      mounted.current = false;
      for (const [key, p] of Object.entries(waiting)) {
        clearTimeout(p.timer);
        delete waiting[key];
        const [channelId, field] = key.split(':') as [string, GuardField];
        flush(channelId, field, p.value);
      }
    };
  }, []);

  const shown = (channelId: string, field: GuardField): number => {
    const key = `${channelId}:${field}`;
    if (key in dirty) return dirty[key];
    // undefined: the store has no limits for this channel yet; null: that guard is off
    const now = live.get(channelId)?.[field];
    return now !== undefined ? now ?? 0 : loaded[channelId]?.[field] ?? 0;
  };

  function change(channelId: string, field: GuardField, value: number, delay: number) {
    const key = `${channelId}:${field}`;
    const prev = shown(channelId, field);
    if (prev > 0) lastOn.current[key] = prev;
    setDirty(d => ({ ...d, [key]: value }));
    if (pending.current[key]) clearTimeout(pending.current[key].timer);
    const timer = setTimeout(() => {
      delete pending.current[key];
      enqueue(channelId, field, value);
    }, delay);
    pending.current[key] = { timer, value };
  }

  /** Queues a save behind any earlier save of the same field (save never rejects). */
  function enqueue(channelId: string, field: GuardField, value: number) {
    const key = `${channelId}:${field}`;
    queues.current[key] = (queues.current[key] ?? Promise.resolve()).then(() => save(channelId, field, value));
  }

  function handleNumber(channelId: string, field: GuardField, raw: string) {
    const num = parseInt(raw, 10);
    // 0 would be "off": that is the switch's job, so the box keeps a limit while typing
    if (!Number.isSafeInteger(num) || num < 1) return;
    change(channelId, field, num, 600);
  }

  function handleToggle(channelId: string, field: GuardField, on: boolean) {
    const restore = lastOn.current[`${channelId}:${field}`] ?? GUARD_DEFAULT[field];
    change(channelId, field, on ? restore : 0, 0);
  }

  async function save(channelId: string, field: GuardField, value: number) {
    const key = `${channelId}:${field}`;
    if (mounted.current) { setSaving(s => ({ ...s, [key]: true })); setError(''); }
    // Only the latest edit clears the dirty value; an older save finishing must not
    const settle = (d: Record<string, number>) => {
      if (d[key] !== value || pending.current[key]) return d;
      const next = { ...d };
      delete next[key];
      return next;
    };
    try {
      const config = await botApi.updateChannelBotConfig(channelId, { [field]: value || null });
      useChannelStore.getState().patchChannel(channelId, { maxBotHops: config.maxBotHops, maxThreadBotHops: config.maxThreadBotHops });
      if (!mounted.current) return;
      setLoaded(l => ({ ...l, [channelId]: { maxBotHops: config.maxBotHops ?? 0, maxThreadBotHops: config.maxThreadBotHops ?? 0 } }));
      setDirty(settle);
    } catch (err) {
      if (!mounted.current) return;
      // Show what the server still has, not the value that failed
      setDirty(settle);
      setError(err instanceof ApiError ? err.code : 'Failed to save');
    } finally {
      if (mounted.current) setSaving(s => ({ ...s, [key]: false }));
    }
  }

  if (channels.length === 0) return null;

  const guard = (ch: Channel, field: GuardField, label: string, unit: string) => {
    const value = shown(ch.id, field);
    const on = value > 0;
    const key = `${ch.id}:${field}`;
    return (
      <div className="flex items-center gap-2">
        <label className="min-h-11 md:min-h-8 flex items-center gap-1.5 text-xs text-text-muted cursor-pointer">
          <input
            type="checkbox"
            role="switch"
            checked={on}
            onChange={e => handleToggle(ch.id, field, e.target.checked)}
            aria-label={`${label} loop guard in #${ch.name}`}
            className="accent-primary"
          />
          {label}
        </label>
        {on ? (
          <input
            type="number"
            min={1}
            inputMode="numeric"
            value={value}
            onChange={e => handleNumber(ch.id, field, e.target.value)}
            aria-label={`${label} limit in #${ch.name} (${unit})`}
            title={`Pause after this many ${unit} in a row`}
            className="min-h-11 md:min-h-8 w-24 px-2 py-1 rounded border border-border bg-surface text-text text-sm text-right"
          />
        ) : (
          <span className="w-24 text-text-muted text-xs">No limit</span>
        )}
        <span className="w-12 text-text-muted text-xs" aria-live="polite">{saving[key] ? 'Saving…' : ''}</span>
      </div>
    );
  };

  return (
    <section className="mb-6">
      <h3 className="text-sm font-semibold text-text mb-2">Loop Guard</h3>
      <p className="text-text-muted text-xs mb-3">
        Off unless you turn it on. A guard stops bots after the number of bot posts in a row you set, until a person
        posts or presses Continue on its notice. The channel guard counts top-level messages; the thread guard counts
        replies inside each thread.
      </p>
      {error && <p className="text-danger text-xs mb-2" role="alert">{error}</p>}
      <div className="flex flex-col gap-1">
        {channels.map((ch) => (
          <div key={ch.id} className="flex flex-wrap items-center gap-x-6 gap-y-1 px-2 py-1.5 rounded hover:bg-surface-hover">
            <span className="flex min-w-32 flex-1 items-center gap-1 text-sm">
              <span className="text-text-muted">#</span>
              <span className="text-text">{ch.name}</span>
            </span>
            {guard(ch, 'maxBotHops', 'Channel', 'bot messages')}
            {guard(ch, 'maxThreadBotHops', 'Threads', 'bot replies in one thread')}
          </div>
        ))}
      </div>
    </section>
  );
}
