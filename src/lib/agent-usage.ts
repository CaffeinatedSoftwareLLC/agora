import { costMicros, findPrice, listModelPrices, priceProvider, type ModelPriceRow } from './model-prices';
import { generateUlid } from '../utils/ulid';

/**
 * Hosted agents in the usage ledger (ai_usage_events, capability 'agent'; migration 110;
 * docs/budgets.md).
 *
 * An agent host reports a run's tokens two ways: one total (`tokensUsed`, as always) and, when
 * its CLI gives one, a split by model and kind (`usage`). Both are cumulative for the run, so a
 * run has ONE ledger row per model, updated by each report, never one row per report. Tokens the
 * host could not split are kept in a row of kind 'total': counted, shown, and never priced.
 *
 * A row's cost comes from the price table as it stands when the row is written, and the row
 * keeps that price beside the cost. A later change to the table does not touch it.
 *
 * Everything here is the agent's own host speaking. In a box the agent can reach its host's
 * token, so these numbers are "the agent says": good enough to bill a trial among people who
 * know each other, not proof against an agent that sets out to under-report.
 */

/** One model's tokens, in kinds that never overlap (lib/model-prices.ts, TokenUsage) */
export interface ModelUsageReport {
    model: string | null;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
    /** Tokens of this report that a cap cut off (readUsage): kept as unsplit tokens, never lost */
    excessTokens?: number;
}

const COUNT = { type: 'integer', minimum: 0, maximum: 9007199254740991 } as const;
/** `usage` on a heartbeat, a completion and a failure (routes/agent-hosts.ts). Absent from a host older than this. */
export const usageSchema = {
    type: 'array', maxItems: 16,
    items: {
        type: 'object', required: ['inputTokens', 'outputTokens'],
        properties: {
            model: { type: ['string', 'null'], maxLength: 100 },
            inputTokens: COUNT, outputTokens: COUNT, cachedInputTokens: COUNT, cacheWriteTokens: COUNT,
        },
    },
} as const;

const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{0,99}$/;
/** The name a ledger row files a model under when nobody named one */
export const UNKNOWN_MODEL = 'unknown';
const modelKey = (reported: string | null | undefined, fallback: string | null | undefined): string => {
    for (const v of [reported, fallback]) if (typeof v === 'string' && MODEL.test(v.trim())) return v.trim();
    return UNKNOWN_MODEL;
};
const whole = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : 0);
/**
 * ai_usage_events.input_tokens and output_tokens are INTEGER columns (migration 110 says why), and
 * readers add the two in SQL. One billion each keeps a row's sum inside an INTEGER.
 */
const INT_CAP = 1_000_000_000;
const int = (v: number): number => Math.min(v, INT_CAP);
/** Cached input and cache writes are BIGINT columns, and the cost sum has to stay exact: 10^12 each is far beyond any real run. */
const CACHE_CAP = 1_000_000_000_000;
const SAFE = Number.MAX_SAFE_INTEGER;
/** `v` capped, and what the cap cut off */
const capped = (v: number, cap: number): [number, number] => (v > cap ? [cap, v - cap] : [v, 0]);
const addSafe = (a: number, b: number): number => Math.min(SAFE, a + b);

/** What a host sent, as rows this file trusts the shape of; null when it sent no split. */
export function readUsage(raw: unknown): ModelUsageReport[] | null {
    if (!Array.isArray(raw) || !raw.length) return null;
    const out: ModelUsageReport[] = [];
    for (const u of raw.slice(0, 16)) {
        if (!u || typeof u !== 'object') continue;
        const r = u as Record<string, unknown>;
        const [inputTokens, e1] = capped(whole(r.inputTokens), INT_CAP);
        const [outputTokens, e2] = capped(whole(r.outputTokens), INT_CAP);
        const [cachedInputTokens, e3] = capped(whole(r.cachedInputTokens), CACHE_CAP);
        const [cacheWriteTokens, e4] = capped(whole(r.cacheWriteTokens), CACHE_CAP);
        out.push({
            model: typeof r.model === 'string' ? r.model : null,
            inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens, excessTokens: addSafe(addSafe(e1, e2), addSafe(e3, e4)),
        });
    }
    return out.length ? out : null;
}

/**
 * The provider whose prices apply to a harness's models. Claude Code, Codex and the Gemini CLI
 * talk to their own vendor. opencode and oh-my-pi run on an OpenRouter key in Agora, and their
 * model IDs name the upstream first (`qwen/qwen3-coder`), which is how OpenRouter rows are kept.
 */
export function usageProvider(adapter: string): string {
    const a = adapter.trim().toLowerCase();
    return a === 'opencode' || a === 'omp' ? 'openrouter' : priceProvider(a);
}

interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }> }

/** The price row a cost was computed from, as the ledger keeps it */
function priceRecord(p: ModelPriceRow) {
    return {
        id: p.id, provider: p.provider, model: p.model,
        inputPriceMicrosPerMtok: p.inputPriceMicrosPerMtok, outputPriceMicrosPerMtok: p.outputPriceMicrosPerMtok,
        cachedInputPriceMicrosPerMtok: p.cachedInputPriceMicrosPerMtok, cacheWritePriceMicrosPerMtok: p.cacheWritePriceMicrosPerMtok,
        checkedOn: p.checkedOn, updatedAt: p.updatedAt,
    };
}

/** The cost of one model's tokens at today's table, with the row it came from; nulls when the table has no row for it. */
export function priceUsage(prices: readonly ModelPriceRow[], adapter: string, model: string, usage: Omit<ModelUsageReport, 'model'>): { costMicros: number | null; price: ReturnType<typeof priceRecord> | null } {
    if (model === UNKNOWN_MODEL) return { costMicros: null, price: null };
    const row = findPrice(prices, model, usageProvider(adapter)) as ModelPriceRow | null;
    return row ? { costMicros: costMicros(row, usage), price: priceRecord(row) } : { costMicros: null, price: null };
}

export interface RunUsageContext { serverId: string; channelId: string | null; sessionId: string; adapter: string; model: string | null; bookedTo: string | null }

/** Who and what a run's usage is filed under. `bookedTo` is the person whose budget it counts against (lib/person-budget.ts), or null. */
export async function runUsageContext(c: Queryable, sessionId: string): Promise<RunUsageContext | null> {
    const r = (await c.query(
        `SELECT s.server_id, s.channel_id, p.adapter, p.model
         FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [sessionId])).rows[0];
    if (!r) return null;
    return { serverId: r.server_id.trim(), channelId: r.channel_id?.trim() ?? null, sessionId: sessionId.trim(), adapter: r.adapter, model: r.model ?? null, bookedTo: null };
}

/**
 * Files a run's usage in the ledger. `totalTokens` is the run's cumulative total as already
 * charged to the session (never lower than an earlier report); `usage` is the host's split, when
 * it sent one. Called inside the run's own transaction, with the run row locked, so two reports
 * of one run never interleave.
 *
 * - Each model's row holds the highest numbers reported so far: a repeated or older report
 *   changes nothing, as with the total.
 * - Tokens in the total that no split accounts for go in the run's 'total' row, unpriced. A host
 *   older than the split reports only a total, so its whole run lands there.
 */
export async function bookRunUsage(c: Queryable, run: { id: string; session_id: string; booked_to?: string | null }, totalTokens: number | null, usage: ModelUsageReport[] | null, context?: RunUsageContext | null): Promise<void> {
    if (totalTokens === null && !usage) return;
    const ctx = context ?? await runUsageContext(c, run.session_id);
    if (!ctx) return;
    // The person the run was booked to when it was claimed (lib/person-budget.ts); every row of the run carries them
    ctx.bookedTo = run.booked_to?.trim() || ctx.bookedTo;
    const runId = run.id.trim();
    const have = (await c.query(
        `SELECT model, usage_kind, input_tokens, output_tokens, cached_input_tokens, cache_write_tokens, unsplit_tokens
         FROM ai_usage_events WHERE agent_run_id = $1`, [runId])).rows;
    const split = new Map<string, Omit<ModelUsageReport, 'model'>>();
    for (const r of have) {
        if (r.usage_kind !== 'split') continue;
        split.set(r.model, { inputTokens: Number(r.input_tokens), outputTokens: Number(r.output_tokens), cachedInputTokens: Number(r.cached_input_tokens), cacheWriteTokens: Number(r.cache_write_tokens) });
    }
    // The same model reported under two spellings of "nobody said" is one model
    const reported = new Map<string, Omit<ModelUsageReport, 'model'>>();
    let excess = 0;
    for (const u of usage ?? []) {
        const key = modelKey(u.model, ctx.model);
        const sum = reported.get(key) ?? { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 };
        const parts = [capped(sum.inputTokens + u.inputTokens, INT_CAP), capped(sum.outputTokens + u.outputTokens, INT_CAP),
            capped(sum.cachedInputTokens + u.cachedInputTokens, CACHE_CAP), capped(sum.cacheWriteTokens + u.cacheWriteTokens, CACHE_CAP)];
        [sum.inputTokens, sum.outputTokens, sum.cachedInputTokens, sum.cacheWriteTokens] = parts.map(p => p[0]);
        excess = addSafe(excess, addSafe(u.excessTokens ?? 0, parts.reduce((a, p) => addSafe(a, p[1]), 0)));
        reported.set(key, sum);
    }
    // A report is a cumulative snapshot of the whole run. When it is at least as large as what is stored and
    // names its models differently (a heartbeat reads `message.model`, the completion `modelUsage`, which may
    // add a suffix), the stored models it no longer names are the same tokens under an old spelling: they go.
    // A smaller one is strictly older than what is stored: its split is ignored entirely, so a late heartbeat
    // under an old spelling cannot put that model back beside the new one and count the run twice.
    const total = (m: Iterable<Omit<ModelUsageReport, 'model'>>) => { let t = 0; for (const u of m) t += u.inputTokens + u.outputTokens + u.cachedInputTokens + u.cacheWriteTokens; return t; };
    const older = reported.size > 0 && split.size > 0 && total(reported.values()) < total(split.values());
    if (older) reported.clear();
    if (reported.size) {
        const gone = [...split.keys()].filter(k => !reported.has(k));
        if (gone.length) {
            await c.query(`DELETE FROM ai_usage_events WHERE agent_run_id = $1 AND usage_kind = 'split' AND model = ANY($2::varchar[])`, [runId, gone]);
            for (const k of gone) split.delete(k);
        }
    }
    const changed = new Set<string>();
    for (const [key, u] of reported) {
        const old = split.get(key);
        const next = {
            inputTokens: Math.max(old?.inputTokens ?? 0, u.inputTokens), outputTokens: Math.max(old?.outputTokens ?? 0, u.outputTokens),
            cachedInputTokens: Math.max(old?.cachedInputTokens ?? 0, u.cachedInputTokens), cacheWriteTokens: Math.max(old?.cacheWriteTokens ?? 0, u.cacheWriteTokens),
        };
        if (!old || next.inputTokens !== old.inputTokens || next.outputTokens !== old.outputTokens || next.cachedInputTokens !== old.cachedInputTokens || next.cacheWriteTokens !== old.cacheWriteTokens) changed.add(key);
        split.set(key, next);
    }
    if (changed.size) {
        const prices = await listModelPrices(c);
        for (const key of changed) {
            const u = split.get(key)!;
            const { costMicros: cost, price } = priceUsage(prices, ctx.adapter, key, u);
            await c.query(
                `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, provider, model, input_tokens, output_tokens, cached_input_tokens, cache_write_tokens,
                                              capability, cost_micros, price, usage_kind, agent_run_id, agent_session_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, $12, 'split', $13, $14)
                 ON CONFLICT (agent_run_id, model, usage_kind) WHERE agent_run_id IS NOT NULL DO UPDATE SET
                    input_tokens = EXCLUDED.input_tokens, output_tokens = EXCLUDED.output_tokens,
                    cached_input_tokens = EXCLUDED.cached_input_tokens, cache_write_tokens = EXCLUDED.cache_write_tokens,
                    cost_micros = EXCLUDED.cost_micros, price = EXCLUDED.price`,
                [generateUlid(), ctx.serverId, ctx.channelId, ctx.bookedTo, usageProvider(ctx.adapter).slice(0, 20), key, u.inputTokens, u.outputTokens, u.cachedInputTokens, u.cacheWriteTokens,
                 cost, price ? JSON.stringify(price) : null, runId, ctx.sessionId]
            );
        }
    }
    // What the total holds beyond the split: unpriced, and said to be
    let splitSum = 0;
    for (const u of split.values()) splitSum += u.inputTokens + u.outputTokens + u.cachedInputTokens + u.cacheWriteTokens;
    const old = have.find(r => r.usage_kind === 'total');
    // Whatever a cap cut off goes here too, even when the total is missing or lower; a report with no split keeps what an earlier one set aside
    // (an older snapshot counts as one with no split: it never removes what an earlier report set aside)
    const floor = usage && !older ? excess : Math.max(excess, Number(old?.unsplit_tokens ?? 0));
    const rest = Math.min(SAFE, Math.max(0, (totalTokens ?? 0) - splitSum, floor));
    if (rest > 0) {
        await c.query(
            `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, provider, model, input_tokens, output_tokens, unsplit_tokens,
                                          capability, cost_micros, price, usage_kind, agent_run_id, agent_session_id)
             VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, 'agent', NULL, NULL, 'total', $8, $9)
             ON CONFLICT (agent_run_id, model, usage_kind) WHERE agent_run_id IS NOT NULL DO UPDATE SET unsplit_tokens = EXCLUDED.unsplit_tokens`,
            [generateUlid(), ctx.serverId, ctx.channelId, ctx.bookedTo, usageProvider(ctx.adapter).slice(0, 20), old?.model ?? modelKey(null, ctx.model), rest, runId, ctx.sessionId]
        );
    } else if (old) {
        // An earlier report had only the total; the split has since accounted for all of it
        await c.query(`DELETE FROM ai_usage_events WHERE agent_run_id = $1 AND usage_kind = 'total'`, [runId]);
    }
}

/** The hub's hook (gateway.ts): looks up what the session runs on, then files the report. */
export async function bookLiveReport(db: Queryable, sessionId: string, tokens: number, detail: LiveUsageDetail, bookedTo: string | null = null): Promise<void> {
    const ctx = await runUsageContext(db, sessionId);
    if (!ctx) return;
    await bookLiveUsage(db, { sessionId: ctx.sessionId, serverId: ctx.serverId, channelId: ctx.channelId, adapter: ctx.adapter, profileModel: ctx.model, bookedTo }, tokens, detail);
}

export interface LiveUsageDetail { model: string | null; inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null }

/**
 * Files one usage report of a live terminal (lib/boxes/live-hub.ts, `live:usage`). A live session
 * has no run, and each report is the tokens of one assistant message, not a running total: one
 * new row per report. Priced when the report carries input and output counts; otherwise a
 * 'total' row, unpriced.
 */
export async function bookLiveUsage(db: Queryable, s: { sessionId: string; serverId: string; channelId?: string | null; adapter: string; profileModel?: string | null; bookedTo?: string | null }, tokens: number, detail: LiveUsageDetail): Promise<void> {
    const model = modelKey(detail.model, s.profileModel ?? null);
    const provider = usageProvider(s.adapter).slice(0, 20);
    if (detail.inputTokens !== null && detail.outputTokens !== null) {
        const [inputTokens, e1] = capped(whole(detail.inputTokens), INT_CAP);
        const [outputTokens, e2] = capped(whole(detail.outputTokens), INT_CAP);
        const [cachedInputTokens, e3] = capped(whole(detail.cachedInputTokens), CACHE_CAP);
        const [cacheWriteTokens, e4] = capped(whole(detail.cacheWriteTokens), CACHE_CAP);
        const u = { inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens };
        const { costMicros: cost, price } = priceUsage(await listModelPrices(db), s.adapter, model, u);
        const rest = Math.min(SAFE, Math.max(0, tokens - (inputTokens + outputTokens + cachedInputTokens + cacheWriteTokens), addSafe(addSafe(e1, e2), addSafe(e3, e4))));
        await db.query(
            `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, provider, model, input_tokens, output_tokens, cached_input_tokens, cache_write_tokens,
                                          capability, cost_micros, price, usage_kind, agent_session_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'agent', $11, $12, 'split', $13)`,
            [generateUlid(), s.serverId, s.channelId ?? null, s.bookedTo ?? null, provider, model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens,
             cost, price ? JSON.stringify(price) : null, s.sessionId]
        );
        // What the split does not account for is a row of its own, unpriced (as in bookRunUsage)
        if (rest > 0) {
            await db.query(
                `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, provider, model, input_tokens, output_tokens, unsplit_tokens, capability, usage_kind, agent_session_id)
                 VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, 'agent', 'total', $8)`,
                [generateUlid(), s.serverId, s.channelId ?? null, s.bookedTo ?? null, provider, model, rest, s.sessionId]
            );
        }
        return;
    }
    await db.query(
        `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, provider, model, input_tokens, output_tokens, unsplit_tokens, capability, usage_kind, agent_session_id)
         VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, 'agent', 'total', $8)`,
        [generateUlid(), s.serverId, s.channelId ?? null, s.bookedTo ?? null, provider, model, tokens, s.sessionId]
    );
}
