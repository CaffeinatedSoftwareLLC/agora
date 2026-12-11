import { useCallback, useEffect, useRef, useState } from 'react';
import { AuxPanelControl } from '../shell/AuxPanelControl';
import { useChannelStore } from '../../stores/channelStore';
import { useSocket } from '../../hooks/useSocket';
import { listProfiles } from '../agents/agentSessions';
import type { AgentProfile } from '../agents/agentSessions';
import { STATUSES, STATUS_LABEL, groupCards, taskApi, taskError, upsertCard } from './taskBoard';
import type { Board, TaskCard } from './taskBoard';
import { BTN, BTN_PRIMARY, INPUT } from './taskStyles';
import { AssigneeSelect } from './AssigneeSelect';
import { GithubRow } from './TaskGithub';
import { CardItem } from './TaskCardItem';
import type { AgentSessionUpdatePayload, TaskCardDeletePayload, TaskCardUpdatePayload } from '../../lib/contracts/ws-events';

/**
 * Task board (docs/task-board.md): the channel's cards by status. Starting a card starts its
 * assignee in a worktree session in the card's own thread; the card follows that session's
 * branch and pull request. Updates arrive as TaskCardUpdate / TaskCardDelete events, and the
 * board reloads when a session in the channel changes.
 */


export function TasksPanel() {
  const channelId = useChannelStore(s => s.activeChannelId);
  const serverId = useChannelStore(s => (channelId ? s.channels.get(channelId)?.serverId : null) ?? null);
  const socket = useSocket();
  const [board, setBoard] = useState<{ channelId: string; data: Board } | null>(null);
  const [error, setError] = useState('');
  const [profiles, setProfiles] = useState<AgentProfile[]>([]);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const channelRef = useRef(channelId);
  useEffect(() => { channelRef.current = channelId; }, [channelId]);

  const load = useCallback(() => {
    if (!channelId) return;
    const forChannel = channelId;
    taskApi.list(forChannel)
      .then(data => { if (channelRef.current === forChannel) { setBoard({ channelId: forChannel, data }); setError(''); } })
      .catch(err => { if (channelRef.current === forChannel) setError(taskError(err)); });
  }, [channelId]);
  useEffect(() => { load(); }, [load]);

  useEffect(() => {
    if (!serverId) return;
    let cancelled = false;
    listProfiles(serverId).then(list => { if (!cancelled) setProfiles(list); }).catch(() => { /* assignee list stays empty */ });
    return () => { cancelled = true; };
  }, [serverId]);

  useEffect(() => {
    if (!socket || !channelId) return;
    const onUpdate = (e: TaskCardUpdatePayload) => {
      if (e.channelId !== channelId) return;
      setBoard(b => b && b.channelId === channelId ? { ...b, data: { ...b.data, cards: upsertCard(b.data.cards, e.card) } } : b);
    };
    const onDelete = (e: TaskCardDeletePayload) => {
      if (e.channelId !== channelId) return;
      setBoard(b => b && b.channelId === channelId ? { ...b, data: { ...b.data, cards: b.data.cards.filter(c => c.id !== e.id) } } : b);
    };
    const onSession = (e: AgentSessionUpdatePayload) => { if (e.channelId === channelId) load(); };
    socket.on('TaskCardUpdate', onUpdate);
    socket.on('TaskCardDelete', onDelete);
    socket.on('AgentSessionUpdate', onSession);
    socket.on('connect', load);
    return () => {
      socket.off('TaskCardUpdate', onUpdate); socket.off('TaskCardDelete', onDelete);
      socket.off('AgentSessionUpdate', onSession); socket.off('connect', load);
    };
  }, [socket, channelId, load]);

  if (!channelId) return null;
  const data = board?.channelId === channelId ? board.data : null;
  const groups = groupCards(data?.cards ?? []);
  const replace = (card: TaskCard) => setBoard(b => b && b.channelId === channelId ? { ...b, data: { ...b.data, cards: upsertCard(b.data.cards, card) } } : b);
  const drop = (id: string) => setBoard(b => b && b.channelId === channelId ? { ...b, data: { ...b.data, cards: b.data.cards.filter(c => c.id !== id) } } : b);

  return (
    <div className="flex w-full shrink-0 flex-col border-l border-border bg-bg md:w-[380px]">
      <div className="flex min-h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-2">
        <AuxPanelControl label="tasks" />
        <h2 className="flex-1 text-[15px] font-semibold text-text">Tasks</h2>
        {data?.canManage && !creating && <button type="button" className={BTN_PRIMARY} onClick={() => setCreating(true)}>New card</button>}
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3">
        {error && <p className="text-sm text-danger">{error}</p>}
        {!data && !error && <p className="text-sm text-text-muted">Loading…</p>}
        {data && <GithubRow key={channelId} channelId={channelId} serverId={serverId} profiles={profiles} onImported={card => replace(card)} />}
        {creating && data && (
          <NewCard channelId={channelId} profiles={profiles} onDone={card => { setCreating(false); if (card) { replace(card); setOpenId(card.id); } }} />
        )}
        {data && data.cards.length === 0 && !creating && (
          <p className="text-sm text-text-muted">
            No cards yet. {data.canManage ? 'Add one, assign an agent and start it: the agent works in its own branch, in the card’s thread.' : 'The owner and directors add cards here.'}
          </p>
        )}
        {data && STATUSES.map(status => {
          const cards = groups[status];
          if (cards.length === 0) return null;
          const collapsed = status === 'done' && !showDone;
          return (
            <section key={status} aria-label={STATUS_LABEL[status]}>
              <h3 className="mb-1 flex items-center gap-2 text-xs font-semibold uppercase tracking-wide text-text-muted">
                {STATUS_LABEL[status]} <span className="font-mono">{cards.length}</span>
                {status === 'done' && (
                  <button type="button" className="ml-auto min-h-[44px] px-2 normal-case text-primary" onClick={() => setShowDone(v => !v)}>
                    {showDone ? 'Hide' : 'Show'}
                  </button>
                )}
              </h3>
              {!collapsed && (
                <ul className="space-y-2">
                  {cards.map(card => (
                    <li key={card.id}>
                      <CardItem card={card} board={data} profiles={profiles} open={openId === card.id}
                        onToggle={() => setOpenId(id => id === card.id ? null : card.id)} onChanged={replace} onDeleted={drop} />
                    </li>
                  ))}
                </ul>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}

function NewCard({ channelId, profiles, onDone }: { channelId: string; profiles: AgentProfile[]; onDone: (card?: TaskCard) => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [profile, setProfile] = useState('');
  const [start, setStart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async () => {
    if (!title.trim() || busy) return;
    setBusy(true); setError('');
    try {
      const res = await taskApi.create(channelId, { title: title.trim(), description, ...(profile ? { profile } : {}), start: start && !!profile });
      onDone(res.card);
    } catch (err) { setError(taskError(err)); } finally { setBusy(false); }
  };
  return (
    <form className="space-y-2 rounded-lg border border-border bg-surface p-3" onSubmit={e => { e.preventDefault(); void submit(); }}>
      <input className={INPUT} aria-label="Card title" placeholder="What needs doing?" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} autoFocus />
      <textarea className={`${INPUT} min-h-24`} aria-label="Card description" placeholder="Details for the agent (optional)" maxLength={3000}
        value={description} onChange={e => setDescription(e.target.value)} />
      <AssigneeSelect profiles={profiles} value={profile} onChange={setProfile} />
      <label className="flex min-h-[44px] items-center gap-2 text-sm text-text">
        <input type="checkbox" checked={start && !!profile} disabled={!profile} onChange={e => setStart(e.target.checked)} />
        Start the agent now
      </label>
      {error && <p className="text-sm text-danger">{error}</p>}
      <div className="flex gap-2">
        <button type="submit" className={BTN_PRIMARY} disabled={busy || !title.trim()}>{busy ? 'Adding…' : 'Add card'}</button>
        <button type="button" className={BTN} onClick={() => onDone()}>Cancel</button>
      </div>
    </form>
  );
}

