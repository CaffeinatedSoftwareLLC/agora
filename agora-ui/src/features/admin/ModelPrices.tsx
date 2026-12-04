import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '../../lib/api';
import { dollarsToMicros, microsToDollars } from '../settings/ai/format';

/**
 * Instance settings → Model prices (docs/model-prices.md): what each provider charges per one
 * million tokens of a model, in US dollars. The server keeps whole micro-dollars; this page shows
 * and takes dollars. A row as this release shipped it is "built in"; a row the admin added or
 * changed is "yours" and is never replaced by a later release.
 */

export interface ModelPriceRow {
  id: string;
  provider: string;
  model: string;
  inputPriceMicrosPerMtok: number;
  outputPriceMicrosPerMtok: number;
  cachedInputPriceMicrosPerMtok: number | null;
  cacheWritePriceMicrosPerMtok: number | null;
  note: string | null;
  sourceUrl: string | null;
  checkedOn: string | null;
  origin: 'seed' | 'owner';
  updatedAt: string;
}

interface Draft {
  provider: string; model: string; input: string; output: string; cached: string; cacheWrite: string;
  note: string; sourceUrl: string; checkedOn: string;
}
const EMPTY: Draft = { provider: '', model: '', input: '', output: '', cached: '', cacheWrite: '', note: '', sourceUrl: '', checkedOn: '' };
const draftOf = (r: ModelPriceRow): Draft => ({
  provider: r.provider, model: r.model, input: microsToDollars(r.inputPriceMicrosPerMtok), output: microsToDollars(r.outputPriceMicrosPerMtok),
  cached: microsToDollars(r.cachedInputPriceMicrosPerMtok), cacheWrite: microsToDollars(r.cacheWritePriceMicrosPerMtok),
  note: r.note ?? '', sourceUrl: r.sourceUrl ?? '', checkedOn: r.checkedOn ?? '',
});

/** Dollars per one million tokens, as the provider's page writes it: "$0.075", "$4". */
export function dollars(micros: number | null): string {
  if (micros === null) return 'as input';
  return `$${String(micros / 1_000_000)}`;
}

/** A link only for an https page; anything else is shown as text. */
function safeHttps(url: string | null): string | null {
  if (!url) return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

const ERRORS: Record<string, string> = {
  invalid_provider: 'The provider is lower-case letters, digits, dots and dashes, for example anthropic or google.',
  invalid_model: 'That is not a model ID. Use the ID the provider\'s API takes, for example claude-sonnet-5-5.',
  model_names_another_provider: 'The model ID starts with another provider\'s name.',
  invalid_source_url: 'The source must be an https:// address.',
  invalid_date: 'That is not a date.',
  price_not_found: 'That row is gone. Reload the page.',
  forbidden: 'Only an instance admin can change prices.',
};
const message = (err: unknown): string => {
  const code = (err as { code?: string } | null)?.code;
  return (code && ERRORS[code]) || code || (err instanceof Error ? err.message : 'The request failed.');
};

const INPUT = 'w-full min-h-11 md:min-h-9 rounded border border-border bg-surface px-2 py-1 text-sm';
const BUTTON = 'min-h-11 md:min-h-9 rounded border border-border px-3 py-1 text-sm hover:bg-surface-hover disabled:opacity-50';

export function ModelPrices() {
  const [rows, setRows] = useState<ModelPriceRow[] | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  /** The row being changed, or null while adding a new one */
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    const res = await api.get<{ prices: ModelPriceRow[] }>('/admin/model-prices');
    setRows(res.prices);
  }, []);
  useEffect(() => { load().catch(e => setError(message(e))); }, [load]);

  const set = (key: keyof Draft) => (e: { target: { value: string } }) => setDraft(d => ({ ...d, [key]: e.target.value }));
  const input = dollarsToMicros(draft.input), output = dollarsToMicros(draft.output);
  const cached = dollarsToMicros(draft.cached), cacheWrite = dollarsToMicros(draft.cacheWrite);
  const problem = !draft.provider.trim() || !draft.model.trim() ? 'Give the provider and the model ID.'
    : input === null || input === undefined || output === null || output === undefined ? 'Give the input and the output price, in dollars per one million tokens.'
    : cached === undefined || cacheWrite === undefined ? 'A cache price is a number of dollars, or empty.'
    : null;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (problem) { setError(problem); return; }
    setBusy(true); setError(''); setNotice('');
    try {
      const res = await api.put<{ price: ModelPriceRow }>('/admin/model-prices', {
        provider: draft.provider.trim(), model: draft.model.trim(),
        inputPriceMicrosPerMtok: input, outputPriceMicrosPerMtok: output,
        cachedInputPriceMicrosPerMtok: cached ?? null, cacheWritePriceMicrosPerMtok: cacheWrite ?? null,
        note: draft.note.trim() || null, sourceUrl: draft.sourceUrl.trim() || null, checkedOn: draft.checkedOn || null,
      });
      await load();
      setNotice(`Saved the price of ${res.price.model}.`);
      setDraft(EMPTY); setEditing(null);
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };

  const remove = async (row: ModelPriceRow) => {
    if (!window.confirm(`Remove the price of ${row.model}? Runs of that model will have no price until you add one.`)) return;
    setBusy(true); setError(''); setNotice('');
    try {
      await api.delete(`/admin/model-prices/${row.id}`);
      await load();
      setNotice(`Removed the price of ${row.model}.`);
      if (editing === row.id) { setDraft(EMPTY); setEditing(null); }
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };

  if (!rows) {
    return <div><h1 className="text-2xl font-bold">Model prices</h1>{error ? <p role="alert" className="text-danger">{error}</p> : <p>Loading model prices…</p>}</div>;
  }
  return (
    <div className="flex max-w-6xl flex-col gap-6">
      <div>
        <h1 className="text-2xl font-bold">Model prices</h1>
        <p className="mt-1 text-sm text-text-muted">
          What each provider charges for a model, in US dollars per one million tokens. Agora uses these to turn the tokens a run used into a cost.
          The built-in rows are list prices read from the providers&apos; own pages on the date shown. Prices change: correct a row when they do.
          A row you add or change is yours and a later Agora release never replaces it. A model with no row has no price.
        </p>
      </div>
      {error && <p role="alert" className="text-sm text-danger">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}

      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm" aria-label="Model prices">
          <thead className="text-text-muted">
            <tr>
              <th className="py-2 pr-4 font-medium">Provider</th>
              <th className="py-2 pr-4 font-medium">Model</th>
              <th className="py-2 pr-4 text-right font-medium">Input</th>
              <th className="py-2 pr-4 text-right font-medium">Output</th>
              <th className="py-2 pr-4 text-right font-medium">Cached input</th>
              <th className="py-2 pr-4 text-right font-medium">Cache write</th>
              <th className="py-2 pr-4 font-medium">Checked</th>
              <th className="py-2 font-medium"><span className="sr-only">Actions</span></th>
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={8} className="py-3 text-text-muted">No prices yet. Add one below.</td></tr>}
            {rows.map(r => {
              const source = safeHttps(r.sourceUrl);
              return (
                <tr key={r.id} className="border-t border-border align-top">
                  <td className="py-2 pr-4">{r.provider}</td>
                  <td className="py-2 pr-4">
                    <span className="break-all font-mono">{r.model}</span>
                    <span className="ml-2 rounded border border-border px-1 text-xs text-text-muted">{r.origin === 'seed' ? 'built in' : 'yours'}</span>
                    {r.note && <p className="mt-1 max-w-md text-xs text-text-muted">{r.note}</p>}
                  </td>
                  <td className="py-2 pr-4 text-right tabular-nums">{dollars(r.inputPriceMicrosPerMtok)}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{dollars(r.outputPriceMicrosPerMtok)}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{dollars(r.cachedInputPriceMicrosPerMtok)}</td>
                  <td className="py-2 pr-4 text-right tabular-nums">{dollars(r.cacheWritePriceMicrosPerMtok)}</td>
                  <td className="py-2 pr-4 whitespace-nowrap">
                    {r.checkedOn ?? '—'}
                    {source && <> · <a className="text-accent hover:underline" href={source} target="_blank" rel="noopener noreferrer">source</a></>}
                  </td>
                  <td className="py-2 whitespace-nowrap">
                    <button type="button" className={BUTTON} disabled={busy} aria-label={`Change the price of ${r.model}`}
                      onClick={() => { setDraft(draftOf(r)); setEditing(r.id); setError(''); setNotice(''); }}>Change</button>{' '}
                    <button type="button" className={BUTTON} disabled={busy} aria-label={`Remove the price of ${r.model}`} onClick={() => remove(r)}>Remove</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <form onSubmit={save} className="flex flex-col gap-3 rounded-lg border border-border p-4" aria-labelledby="model-price-form">
        <h2 id="model-price-form" className="text-lg font-semibold">{editing ? `Change the price of ${draft.model}` : 'Add a model'}</h2>
        <p className="text-sm text-text-muted">
          Dollars per one million tokens. Leave a cache price empty when the provider charges cached tokens as plain input.
          {!editing && ' Saving a provider and model that are already in the table replaces that row.'}
        </p>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          <label className="flex flex-col gap-1 text-sm text-text-muted">Provider
            <input className={INPUT} value={draft.provider} onChange={set('provider')} maxLength={32} placeholder="anthropic" disabled={!!editing} autoCapitalize="none" spellCheck={false} />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted sm:col-span-1 lg:col-span-2">Model ID
            <input className={`${INPUT} font-mono`} value={draft.model} onChange={set('model')} maxLength={128} placeholder="claude-sonnet-5-5" disabled={!!editing} autoCapitalize="none" spellCheck={false} />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Input ($)
            <input className={INPUT} inputMode="decimal" value={draft.input} onChange={set('input')} placeholder="2" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Output ($)
            <input className={INPUT} inputMode="decimal" value={draft.output} onChange={set('output')} placeholder="10" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Cached input ($, optional)
            <input className={INPUT} inputMode="decimal" value={draft.cached} onChange={set('cached')} placeholder="0.1" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Cache write ($, optional)
            <input className={INPUT} inputMode="decimal" value={draft.cacheWrite} onChange={set('cacheWrite')} placeholder="2.5" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Checked on (optional)
            <input className={INPUT} type="date" value={draft.checkedOn} onChange={set('checkedOn')} />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted">Source page (optional)
            <input className={INPUT} type="url" value={draft.sourceUrl} onChange={set('sourceUrl')} maxLength={500} placeholder="https://…" />
          </label>
          <label className="flex flex-col gap-1 text-sm text-text-muted sm:col-span-2 lg:col-span-3">Note (optional): what this price leaves out
            <input className={INPUT} value={draft.note} onChange={set('note')} maxLength={500} />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={BUTTON} disabled={busy}>{editing ? 'Save the change' : 'Add the price'}</button>
          {editing && <button type="button" className={BUTTON} disabled={busy} onClick={() => { setDraft(EMPTY); setEditing(null); setError(''); }}>Cancel</button>}
        </div>
      </form>
    </div>
  );
}
