/**
 * The price table per model (docs/model-prices.md, migration 109) and the arithmetic that turns
 * a run's token use into money. The pure part of this file has no imports and reads no database,
 * so anything that needs a cost (capability routes, model agents, a budget) can share it.
 *
 * Unit, everywhere: micro-USD (millionths of a US dollar) per one million tokens, as on capability
 * routes and model agents. So a price in micros is also the cost of ONE token in millionths of a
 * micro, and `tokens * price / 1_000_000` is the cost in micros.
 */

/** What a provider charges for one model, per one million tokens, in micro-USD. */
export interface ModelPrice {
    provider: string;
    /** The provider's own model ID, lower case (`claude-sonnet-5-5`, `gemini-4-neon`). */
    model: string;
    inputPriceMicrosPerMtok: number;
    outputPriceMicrosPerMtok: number;
    /** Input read from the provider's prompt cache; null: charged as plain input. */
    cachedInputPriceMicrosPerMtok: number | null;
    /** Input written to the provider's prompt cache; null: charged as plain input. */
    cacheWritePriceMicrosPerMtok: number | null;
}

/**
 * The tokens of one run, in four kinds that never overlap:
 * - `inputTokens`: input that was neither read from the prompt cache nor written to it;
 * - `cachedInputTokens`: input read from the prompt cache;
 * - `cacheWriteTokens`: input written to the prompt cache;
 * - `outputTokens`: everything the model produced, thinking included.
 *
 * Providers report these differently. Anthropic's `input_tokens` already leaves the cache kinds
 * out (`cache_read_input_tokens`, `cache_creation_input_tokens`). Gemini's `promptTokenCount`
 * includes `cachedContentTokenCount`, so the caller subtracts it first. Whoever fills this in is
 * responsible for that; this file only multiplies.
 */
export interface TokenUsage {
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens?: number;
    cacheWriteTokens?: number;
}

/** Prices as capability routes and model agents hold them: either may be missing. */
export interface PartialPrice {
    inputPriceMicrosPerMtok: number | null;
    outputPriceMicrosPerMtok: number | null;
    cachedInputPriceMicrosPerMtok?: number | null;
    cacheWritePriceMicrosPerMtok?: number | null;
}

const tokens = (n: number | undefined): number => (typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0);

/**
 * The cost of `usage` at `price`, in micro-USD, rounded to the nearest micro. A missing cache
 * price counts those tokens as plain input; a missing input or output price counts as zero (as
 * capability routes always have). Never negative, never NaN: a count that is not a positive
 * number counts as zero.
 */
export function costMicros(price: PartialPrice, usage: TokenUsage): number {
    const input = price.inputPriceMicrosPerMtok ?? 0;
    const output = price.outputPriceMicrosPerMtok ?? 0;
    const cached = price.cachedInputPriceMicrosPerMtok ?? input;
    const write = price.cacheWritePriceMicrosPerMtok ?? input;
    const total = tokens(usage.inputTokens) * input + tokens(usage.outputTokens) * output
        + tokens(usage.cachedInputTokens) * cached + tokens(usage.cacheWriteTokens) * write;
    return Math.round(total / 1_000_000);
}

/**
 * A model ID as the table holds it: lower case, without Gemini's `models/` prefix, and with a
 * leading `<provider>/` taken off and returned (`anthropic/claude-sonnet-5-5`, as OpenRouter
 * writes it). Null for something that is not a model ID.
 */
export function normalizeModel(model: string): { model: string; provider: string | null } | null {
    let id = model.trim().toLowerCase();
    if (id.startsWith('models/')) id = id.slice('models/'.length);
    let provider: string | null = null;
    const slash = id.indexOf('/');
    if (slash > 0 && slash === id.lastIndexOf('/')) { provider = id.slice(0, slash); id = id.slice(slash + 1); }
    // Square brackets only for a harness's suffix (`claude-opus-5-5[1m]`); a row in the table never has them
    return /^[a-z0-9][a-z0-9._:@\[\]-]{0,127}$/.test(id) ? { model: id, provider } : null;
}

/**
 * What may follow a row's model ID for the row to still price it: version suffixes only. A date
 * (`-20251001`, `-09-2026`), a build number (`-001`), `-latest`, `-preview`, `-exp` and what a harness
 * or a cloud adds (`@20251001`, `[1m]`). Not a word (`-lite`, `-tts`) and not `:free` or `:online`:
 * those are other models or other prices. So `claude-haiku-4-5-20251001` is priced by the
 * `claude-haiku-4-5` row, and `claude-opus-5-5` is NOT priced by the `claude-opus-5` row: a model
 * with no row of its own has no price, which is better than a wrong one.
 */
const VERSION_SUFFIX = /^(?:-\d{8}|-\d{2}-\d{2,4}|-\d{3}|-latest|-preview|-exp|@[a-z0-9.-]+|\[[a-z0-9]+\])+$/;

/** A provider name as the table holds it, from the names the adapters and the harnesses use. */
const PROVIDER_ALIASES: Record<string, string> = { claude: 'anthropic', gemini: 'google', 'google-ai': 'google', 'google-vertex': 'google', codex: 'openai' };
export const priceProvider = (name: string): string => { const p = name.trim().toLowerCase(); return PROVIDER_ALIASES[p] ?? p; };

/**
 * The row that prices `model`, or null. An exact match first; otherwise the longest row whose ID
 * the model's ID extends by a version suffix. `provider` (or a `<provider>/` prefix on the ID)
 * limits the search to that provider's rows; without one, a model ID that two providers both have
 * a row for is ambiguous and has no price.
 */
export function findPrice(prices: readonly ModelPrice[], model: string, provider?: string | null): ModelPrice | null {
    const id = normalizeModel(model);
    if (!id) return null;
    const want = provider ? priceProvider(provider) : id.provider ? priceProvider(id.provider) : null;
    const rows = want ? prices.filter(p => p.provider === want) : prices;
    const pick = (matches: ModelPrice[]): ModelPrice | null => {
        if (!matches.length) return null;
        const longest = Math.max(...matches.map(m => m.model.length));
        const best = matches.filter(m => m.model.length === longest);
        return best.length === 1 ? best[0] : null;
    };
    const exact = rows.filter(p => p.model === id.model);
    if (exact.length) return pick(exact);
    return pick(rows.filter(p => id.model.startsWith(p.model) && VERSION_SUFFIX.test(id.model.slice(p.model.length))));
}

/**
 * The cost of a run in micro-USD: `usage` at the table's price for `model`. Null when the table
 * has no price for that model; the caller decides what an unpriced run means (it is never free
 * by default).
 */
export function priceOf(model: string, usage: TokenUsage, prices: readonly ModelPrice[], provider?: string | null): number | null {
    const price = findPrice(prices, model, provider);
    return price ? costMicros(price, usage) : null;
}

// ─── The table ───

interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }

export interface ModelPriceRow extends ModelPrice {
    id: string;
    note: string | null;
    sourceUrl: string | null;
    /** The day the price was read from the provider's page (YYYY-MM-DD), or null. */
    checkedOn: string | null;
    /** `seed`: as this release shipped it. `owner`: added or changed by an instance admin. */
    origin: 'seed' | 'owner';
    updatedAt: string;
}

const num = (v: string | number | null): number | null => (v === null || v === undefined ? null : Number(v));

export const MODEL_PRICE_COLUMNS = `id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok, cached_input_price_micros_per_mtok,
    cache_write_price_micros_per_mtok, note, source_url, to_char(checked_on, 'YYYY-MM-DD') AS checked_on, origin, updated_at`;

export function modelPriceRow(r: any): ModelPriceRow {
    return {
        id: r.id.trim(), provider: r.provider, model: r.model,
        inputPriceMicrosPerMtok: Number(r.input_price_micros_per_mtok), outputPriceMicrosPerMtok: Number(r.output_price_micros_per_mtok),
        cachedInputPriceMicrosPerMtok: num(r.cached_input_price_micros_per_mtok), cacheWritePriceMicrosPerMtok: num(r.cache_write_price_micros_per_mtok),
        note: r.note ?? null, sourceUrl: r.source_url ?? null, checkedOn: r.checked_on ?? null, origin: r.origin,
        updatedAt: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    };
}

/** Every row, by provider and model. */
export async function listModelPrices(db: Queryable): Promise<ModelPriceRow[]> {
    const res = await db.query(`SELECT ${MODEL_PRICE_COLUMNS} FROM model_prices ORDER BY provider, model`);
    return res.rows.map(modelPriceRow);
}
