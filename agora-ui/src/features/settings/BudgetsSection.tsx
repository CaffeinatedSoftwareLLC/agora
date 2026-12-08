import { useCallback, useEffect, useState } from 'react';
import { api, ApiError } from '../../lib/api';

/** One person's budget and what the usage ledger says against it (GET /servers/:id/budgets; docs/budgets.md). Money in micro-dollars. */
export interface Budget {
  limitMicros: number;
  period: 'none' | 'monthly';
  periodStart: string;
  /** When a monthly budget starts again; null for one with no reset */
  resetsAt: string | null;
  spentMicros: number;
  leftMicros: number;
  /** Tokens counted but not priced: not in the spend */
  unpricedTokens: number;
  exhausted: boolean;
}
export interface BudgetPerson { userId: string; username: string; budget: Budget | null }
interface BudgetsResponse { isOwner: boolean; mine: Budget | null; people?: BudgetPerson[] }

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(2)}`;
const day = (iso: string) => new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
/** "this month (resets Jan 1, 2027)" or "since Dec 8, 2026" */
function periodText(b: Budget): string {
  return b.period === 'monthly' && b.resetsAt ? `this month (starts again ${day(b.resetsAt)}, UTC)` : `since ${day(b.periodStart)}`;
}

function errorText(err: unknown): string {
  if (err instanceof ApiError) {
    const message = (err.body as { message?: unknown } | undefined)?.message;
    if (typeof message === 'string') return message;
    return err.status === 403 ? 'Only the server owner can do this.' : err.code;
  }
  return 'Request failed';
}

const input = 'min-h-11 md:min-h-9 w-28 bg-bg border border-border rounded px-3 py-1.5 text-sm text-text focus:outline-none focus:ring-2 focus:ring-primary';
const button = 'min-h-11 md:min-h-9 rounded border border-border px-3 py-1.5 text-sm text-text hover:bg-surface-hover disabled:opacity-50';

/** What the person sees of their own budget: spent, left, and when it starts again. */
function MyBudget({ mine }: { mine: Budget | null }) {
  if (!mine) return <p className="text-sm text-text-muted" data-testid="my-budget">You have no budget on this server: what your agents spend has no limit.</p>;
  return (
    <div className="text-sm text-text" data-testid="my-budget">
      <p>
        Spent <b>{dollars(mine.spentMicros)}</b> of <b>{dollars(mine.limitMicros)}</b> {periodText(mine)}. Left: <b>{dollars(mine.leftMicros)}</b>.
      </p>
      {mine.unpricedTokens > 0 && (
        <p className="mt-1 text-xs text-text-muted">
          Plus {mine.unpricedTokens.toLocaleString('en-US')} tokens that could not be priced. They are not in the amount spent.
        </p>
      )}
      {mine.exhausted && (
        <p className="mt-1 text-danger" role="status">
          Used up. Your agents start no new work until the server&apos;s owner raises or resets your budget.
        </p>
      )}
    </div>
  );
}

function PersonRow({ serverId, person, onSaved }: { serverId: string; person: BudgetPerson; onSaved: () => void }) {
  const b = person.budget;
  const [amount, setAmount] = useState(b ? (b.limitMicros / 1_000_000).toFixed(2) : '');
  const [period, setPeriod] = useState<'none' | 'monthly'>(b?.period ?? 'none');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const micros = Math.round(Number(amount) * 1_000_000);
  const valid = amount.trim() !== '' && Number.isFinite(Number(amount)) && micros >= 0 && Number.isSafeInteger(micros);

  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); onSaved(); } catch (err) { setError(errorText(err)); } finally { setBusy(false); }
  };
  const path = `/servers/${serverId}/budgets/${person.userId}`;
  const label = `Budget in dollars for ${person.username}`;

  return (
    <tr className="border-t border-border align-top">
      <td className="py-2 pr-3">
        <div className="font-medium text-text">{person.username}</div>
        <div className="text-xs text-text-muted">
          {b ? <>Spent {dollars(b.spentMicros)} {periodText(b)}{b.exhausted ? ' · used up' : ''}</> : 'No budget: no limit'}
          {b && b.unpricedTokens > 0 ? <> · {b.unpricedTokens.toLocaleString('en-US')} tokens unpriced</> : null}
        </div>
      </td>
      <td className="py-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-text-muted" aria-hidden="true">$</span>
          <input type="number" inputMode="decimal" min={0} step="0.01" value={amount} onChange={e => setAmount(e.target.value)}
            aria-label={label} placeholder="25.00" className={input} />
          <select value={period} onChange={e => setPeriod(e.target.value as 'none' | 'monthly')} aria-label={`Period for ${person.username}`}
            className="min-h-11 md:min-h-9 rounded border border-border bg-bg px-2 text-sm text-text">
            <option value="none">No reset</option>
            <option value="monthly">Monthly</option>
          </select>
          <button type="button" className={button} disabled={busy || !valid}
            onClick={() => void run(() => api.put(path, { limitMicros: micros, period }))}>Save</button>
          {b && (
            <>
              <button type="button" className={button} disabled={busy}
                onClick={() => void run(() => api.put(path, { limitMicros: b.limitMicros, period: b.period, reset: true }))}>Reset count</button>
              <button type="button" className={button} disabled={busy}
                onClick={() => void run(() => api.delete(path))}>Remove</button>
            </>
          )}
        </div>
        {error && <p className="mt-1 text-sm text-danger" role="alert">{error}</p>}
      </td>
    </tr>
  );
}

/**
 * Settings → Agents → Budgets: a spending limit in dollars per person in this server, for the
 * hosted agents' work booked to them (docs/budgets.md). Everyone sees their own; the server's
 * owner sees everyone's and sets them. Hidden on a server too old to have budgets.
 */
export function BudgetsSection({ serverId }: { serverId: string }) {
  const [data, setData] = useState<BudgetsResponse | null>(null);
  const [version, setVersion] = useState(0);
  const reload = useCallback(() => setVersion(v => v + 1), []);

  useEffect(() => {
    let live = true;
    api.get<BudgetsResponse>(`/servers/${serverId}/budgets`)
      .then(r => { if (live) setData(r); })
      .catch(() => { if (live) setData(null); });
    return () => { live = false; };
  }, [serverId, version]);

  if (!data) return null;
  return (
    <section id="budgets" className="mb-8" aria-label="Budgets">
      <h3 className="mb-1 text-lg font-semibold text-text">Budgets</h3>
      <p className="mb-3 text-xs text-text-muted">
        A budget is a limit in US dollars on what the hosted agents cost for one person: every model and provider together. A run counts
        for the person whose message woke the agent, or the box&apos;s owner when a bot or Agora woke it. Once it is used up, no agent starts
        work for that person until the owner raises or resets it; a run already going finishes. No budget means no limit.
      </p>
      <h4 className="mb-1 text-sm font-semibold text-text">Yours</h4>
      <MyBudget mine={data.mine} />
      {data.isOwner && data.people && (
        <>
          <h4 className="mb-1 mt-4 text-sm font-semibold text-text">Everyone in this server</h4>
          <p className="mb-2 text-xs text-text-muted">
            Only you see this list. Tokens on a model with no price are shown, not counted: a person with a budget can only use priced
            models, and not a live terminal mode that does not count tokens.
          </p>
          <table className="w-full text-left">
            <thead className="sr-only">
              <tr><th scope="col">Person and spend</th><th scope="col">Budget</th></tr>
            </thead>
            <tbody>
              {data.people.map(p => (
                <PersonRow key={`${p.userId}:${p.budget?.limitMicros ?? 'none'}:${p.budget?.period ?? ''}`} serverId={serverId} person={p} onSaved={reload} />
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}
