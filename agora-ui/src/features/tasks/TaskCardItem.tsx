import { useEffect, useRef, useState } from 'react';
import { useUIStore } from '../../stores/uiStore';
import { compactTokens, limitStopText, limitValue, runAgentCommand, stopLabel, validLimit } from '../agents/agentSessions';
import type { AgentProfile } from '../agents/agentSessions';
import { SessionWorkspace } from '../agents/SessionWorkspace';
import { SESSION_LABEL, STATUSES, STATUS_LABEL, cardSessionState, safeUrl, startError, taskApi, taskError } from './taskBoard';
import type { Board, CardStatus, TaskCard } from './taskBoard';
import { BTN, BTN_PRIMARY, INPUT, DOT } from './taskStyles';
import { AssigneeSelect } from './AssigneeSelect';

interface CardItemProps {
  card: TaskCard;
  board: Board;
  profiles: AgentProfile[];
  open: boolean;
  onToggle: () => void;
  onChanged: (card: TaskCard) => void;
  onDeleted: (id: string) => void;
}

export function CardItem({ card, board, profiles, open, onToggle, onChanged, onDeleted }: CardItemProps) {
  const openThread = useUIStore(s => s.openThreadView);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error?: boolean } | null>(null);
  const [editing, setEditing] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => { abort.current = new AbortController(); return () => abort.current?.abort(); }, []);

  const state = cardSessionState(card);
  const live = card.session?.state === 'live';
  const pr = safeUrl(card.prUrl);
  const issueUrl = card.issue ? safeUrl(card.issue.url) : null;
  const issueRef = card.issue ? `${card.issue.repo}#${card.issue.number}` : '';
  const act = async (fn: () => Promise<string | void>) => {
    setBusy(true); setNotice(null);
    try {
      const text = await fn();
      if (!abort.current?.signal.aborted && text) setNotice({ text });
    } catch (err) {
      if (!abort.current?.signal.aborted) setNotice({ text: taskError(err), error: true });
    } finally { if (!abort.current?.signal.aborted) setBusy(false); }
  };
  const update = (body: Parameters<typeof taskApi.update>[2]) => act(async () => { onChanged((await taskApi.update(card.channelId, card.id, body)).card); });

  return (
    <article className="rounded-lg border border-border bg-surface">
      <button type="button" className="flex min-h-[44px] w-full items-start gap-2 px-3 py-2 text-left" aria-expanded={open} onClick={onToggle}>
        <span aria-hidden="true" className={`mt-1.5 inline-block h-2.5 w-2.5 shrink-0 rounded-full ${DOT[state]}`} />
        <span className="min-w-0 flex-1">
          <span className="block break-words text-sm font-medium text-text">{card.title}</span>
          <span className="block text-xs text-text-muted">
            {card.profile ? card.profile.name : 'Unassigned'} · {SESSION_LABEL[state]}
            {card.prState ? ` · PR ${card.prState}` : ''}
            {card.fromRule && <span className="ml-1 rounded border border-border px-1 text-[11px]" title="Made by this channel's GitHub automation rule">from rule</span>}
          </span>
        </span>
      </button>

      {open && (
        <div className="min-w-0 space-y-3 border-t border-border px-3 py-2 text-sm">
          {editing ? (
            <EditCard card={card} onCancel={() => setEditing(false)}
              onSave={body => { setEditing(false); void update(body); }} />
          ) : card.description ? (
            <p className="whitespace-pre-wrap break-words text-text">{card.description}</p>
          ) : <p className="text-text-muted">No description.</p>}

          {card.issue && (
            <p className="text-xs">
              <span className="text-text-muted">GitHub issue </span>
              {issueUrl ? <a className="break-all text-primary underline" href={issueUrl} target="_blank" rel="noreferrer">{issueRef}</a>
                : <span className="break-all font-mono">{issueRef}</span>}
              {card.issueClosedAt && <span className="ml-2 text-text-muted">· issue closed on GitHub</span>}
            </p>
          )}

          {card.ruleNote && <p className="text-xs text-text-muted">{card.ruleNote}</p>}

          {card.session && (
            <dl className="grid grid-cols-[auto_1fr] gap-x-2 gap-y-1 text-xs">
              <dt className="text-text-muted">Session</dt>
              <dd className="break-all font-mono">{card.session.id.slice(0, 10)}… · {card.session.state}{card.session.endReason ? ` (${stopLabel(card.session)})` : ''}</dd>
              {card.session.branch && <><dt className="text-text-muted">Branch</dt>
                <dd className="break-all font-mono">{card.session.branch}{card.session.headSha ? ` @ ${card.session.headSha.slice(0, 12)}` : ''}</dd></>}
              <dt className="text-text-muted">Tokens</dt>
              <dd className="font-mono">{compactTokens(card.session.tokensUsed)}{card.session.tokenBudget == null ? ' · no limit' : ` / ${compactTokens(card.session.tokenBudget)}`}</dd>
              {card.session.changedPaths.length > 0 && <><dt className="text-text-muted">Last run</dt>
                <dd>{card.session.changedPaths.length} changed {card.session.changedPaths.length === 1 ? 'file' : 'files'}</dd></>}
            </dl>
          )}
          {card.session?.state === 'shelved' && card.session.endReason === 'budget' && (
            <p role="alert" className="rounded-lg border border-border bg-bg/60 p-2 text-xs">{limitStopText(card.session)}</p>
          )}
          {board.isOwner && card.session && card.session.state !== 'ended' && (
            <RaiseBudget key={`budget-${card.session.id}`} card={card} busy={busy}
              onSave={async tokenBudget => {
                let saved = false;
                await act(async () => {
                  const r = await runAgentCommand(card.channelId, { command: 'budget', sessionId: card.session!.id, tokenBudget });
                  onChanged({ ...card, session: { ...card.session!, tokenBudget: r.session ? r.session.tokenBudget ?? null : tokenBudget } });
                  saved = true;
                  return card.session!.state === 'shelved' ? 'Limit saved. Press Resume to continue.' : 'Limit saved.';
                });
                return saved;
              }} />
          )}
          {(pr || card.mergedSha) && (
            <p className="text-xs">
              {pr && <a className="break-all text-primary underline" href={pr} target="_blank" rel="noreferrer">Pull request ({card.prState ?? 'open'})</a>}
              {card.mergedSha && <span className="font-mono"> Squash-merged @ {card.mergedSha.slice(0, 12)}</span>}
            </p>
          )}

          <div className="flex flex-wrap gap-2">
            {card.threadId && <button type="button" className={BTN} onClick={() => openThread(card.channelId, card.threadId!)}>Open thread</button>}
            {board.canManage && card.profile && !live && (
              <button type="button" className={BTN_PRIMARY} disabled={busy}
                onClick={() => void act(async () => {
                  try {
                    const r = await taskApi.start(card.channelId, card.id); onChanged(r.card); return r.action === 'resumed' ? 'Session resumed.' : 'Agent started.';
                  } catch (err) { throw new Error(startError(err, card)); }
                })}>
                {card.session?.state === 'shelved' && card.session.profile === card.profile.name ? 'Resume' : 'Start'}
              </button>
            )}
            {board.canManage && live && (
              <button type="button" className={BTN} disabled={busy}
                onClick={() => void act(async () => { await taskApi.endSession(card.channelId, card.session!.id); return 'Session ended.'; })}>
                End session
              </button>
            )}
            {board.canManage && card.session && (
              <button type="button" className={BTN} disabled={busy || card.session.running}
                onClick={() => void act(() => taskApi.refreshPr(card.channelId, card.session!.id, abort.current?.signal))}>
                Check PR
              </button>
            )}
          </div>

          {board.canManage && (
            <div className="grid grid-cols-2 gap-2">
              <select className={INPUT} aria-label="Status" value={card.status} disabled={busy}
                onChange={e => void update({ status: e.target.value as CardStatus })}>
                {STATUSES.map(s => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
              </select>
              <AssigneeSelect profiles={profiles} value={card.profile?.name ?? ''} disabled={busy || live}
                onChange={v => void update({ profile: v || null })} />
            </div>
          )}

          {card.session && <SessionWorkspace key={card.session.id} channelId={card.channelId} sessionId={card.session.id}
            running={card.session.running} onChanged={() => { /* the card updates from TaskCardUpdate */ }} />}

          {board.canManage && !editing && (
            confirmDelete ? (
              <div role="group" aria-label="Confirm delete" className="space-y-2 rounded border border-danger p-2">
                <p>Delete this card? Its thread{card.session ? ' and session stay; end the session first if it should stop' : ' stays'}.</p>
                <div className="flex gap-2">
                  <button type="button" className={BTN} disabled={busy}
                    onClick={() => void act(async () => { await taskApi.remove(card.channelId, card.id); onDeleted(card.id); })}>Delete</button>
                  <button type="button" className={BTN} onClick={() => setConfirmDelete(false)}>Cancel</button>
                </div>
              </div>
            ) : (
              <div className="flex gap-2">
                <button type="button" className={BTN} onClick={() => setEditing(true)}>Edit</button>
                <button type="button" className={`${BTN} text-danger`} onClick={() => setConfirmDelete(true)}>Delete</button>
              </div>
            )
          )}
          <p aria-live="polite" className={`min-h-[1.25rem] text-sm ${notice?.error ? 'text-danger' : 'text-text-muted'}`}>
            {busy ? 'Working…' : notice?.text ?? ''}
          </p>
        </div>
      )}
    </article>
  );
}

/**
 * The owner gives the card's session its own token limit (the agent-commands `budget` command),
 * or clears it (empty) so the agent's "Tokens per session" in Settings → Agents applies, which is
 * no limit unless the owner set one. Any positive whole number is accepted.
 */
function RaiseBudget({ card, busy, onSave }: { card: TaskCard; busy: boolean; onSave: (tokenBudget: number | null) => Promise<boolean> }) {
  const current = card.session!.tokenBudget;
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState(current == null ? '' : String(current));
  const valid = validLimit(value, true) && limitValue(value) !== current;
  if (!open) {
    return <button type="button" className={BTN} disabled={busy} onClick={() => { setValue(current == null ? '' : String(current)); setOpen(true); }}>Set token limit</button>;
  }
  return (
    <form className="flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); if (valid) void onSave(limitValue(value)).then(saved => { if (saved) setOpen(false); }); }}>
      <label className="flex min-w-0 flex-1 flex-col text-xs text-text-muted">This session's token limit (empty: follows the agent's setting)
        <input className={INPUT} type="number" min={1} step={1} inputMode="numeric" value={value} placeholder="No limit of its own" aria-label="Card session token limit"
          onChange={e => setValue(e.target.value)} />
      </label>
      <button type="submit" className={BTN_PRIMARY} disabled={busy || !valid}>Save limit</button>
      <button type="button" className={BTN} onClick={() => setOpen(false)}>Cancel</button>
    </form>
  );
}

function EditCard({ card, onSave, onCancel }: { card: TaskCard; onSave: (body: { title: string; description: string }) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(card.title);
  const [description, setDescription] = useState(card.description);
  return (
    <form className="space-y-2" onSubmit={e => { e.preventDefault(); if (title.trim()) onSave({ title: title.trim(), description }); }}>
      <input className={INPUT} aria-label="Card title" maxLength={200} value={title} onChange={e => setTitle(e.target.value)} />
      <textarea className={`${INPUT} min-h-24`} aria-label="Card description" maxLength={3000} value={description} onChange={e => setDescription(e.target.value)} />
      <div className="flex gap-2">
        <button type="submit" className={BTN_PRIMARY} disabled={!title.trim()}>Save</button>
        <button type="button" className={BTN} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
