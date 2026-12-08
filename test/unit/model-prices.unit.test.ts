import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { costMicros, findPrice, normalizeModel, priceOf, priceProvider, type ModelPrice } from '../../src/lib/model-prices';
import { computeCostMicros } from '../../src/ai/routing';

// The price table per model (docs/model-prices.md): the arithmetic and the model matching.

const row = (provider: string, model: string, input: number, output: number, cached: number | null = null, cacheWrite: number | null = null): ModelPrice =>
    ({ provider, model, inputPriceMicrosPerMtok: input, outputPriceMicrosPerMtok: output, cachedInputPriceMicrosPerMtok: cached, cacheWritePriceMicrosPerMtok: cacheWrite });
const USD = 1_000_000;
const TABLE: ModelPrice[] = [
    row('anthropic', 'claude-sonnet-5-5', 2 * USD, 10 * USD, 0.1 * USD, 2.5 * USD),
    row('anthropic', 'claude-opus-5', 5 * USD, 25 * USD, 0.5 * USD, 6.25 * USD),
    row('anthropic', 'claude-opus-5-5', 4 * USD, 20 * USD, 0.2 * USD, 5 * USD),
    row('anthropic', 'claude-haiku-4-5', 1 * USD, 5 * USD, 0.1 * USD, 1.25 * USD),
    row('google', 'gemini-4-neon', 3 * USD, 15 * USD, 0.15 * USD),
    row('google', 'gemini-3.8-flash', 0.75 * USD, 3.75 * USD, 0.075 * USD),
    row('google', 'gemini-3.1-pro-preview', 2 * USD, 12 * USD, 0.2 * USD),
];

describe('costMicros', () => {
    it('prices the four kinds of token, each at its own rate', () => {
        const sonnet = TABLE[0];
        // 1M of each: $2 + $10 + $0.10 + $2.50
        expect(costMicros(sonnet, { inputTokens: 1_000_000, outputTokens: 1_000_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 1_000_000 })).toBe(14_600_000);
        // A typical agent run: mostly cache reads
        expect(costMicros(sonnet, { inputTokens: 12_000, outputTokens: 3_500, cachedInputTokens: 480_000, cacheWriteTokens: 20_000 }))
            .toBe(Math.round((12_000 * 2 + 3_500 * 10 + 480_000 * 0.1 + 20_000 * 2.5)));
        expect(costMicros(sonnet, { inputTokens: 0, outputTokens: 0 })).toBe(0);
    });
    it('counts near the safe-integer limit neither overflow nor lose precision', () => {
        const p = { inputPriceMicrosPerMtok: 15_000_000, outputPriceMicrosPerMtok: 75_000_000, cachedInputPriceMicrosPerMtok: 1_500_000, cacheWritePriceMicrosPerMtok: 18_750_000 };
        const n = 9_007_199_254_740_991;
        const exact = (BigInt(n) * 15_000_000n + 500_000n) / 1_000_000n;
        expect(BigInt(costMicros(p, { inputTokens: n, outputTokens: 0 }))).toBe(exact > BigInt(n) ? BigInt(n) : exact);
        expect(costMicros(p, { inputTokens: n, outputTokens: n, cachedInputTokens: n, cacheWriteTokens: n })).toBe(Number.MAX_SAFE_INTEGER);
        // Exact where the float product would not be
        expect(costMicros({ inputPriceMicrosPerMtok: 3_000_000, outputPriceMicrosPerMtok: 0 }, { inputTokens: 1_000_000_000_000_001, outputTokens: 0 })).toBe(3_000_000_000_000_003);
    });
    it('a missing cache price charges those tokens as plain input', () => {
        const neon = TABLE[4];
        expect(costMicros(neon, { inputTokens: 0, outputTokens: 0, cachedInputTokens: 1_000_000 })).toBe(150_000);
        // No cache write price for Gemini: as input
        expect(costMicros(neon, { inputTokens: 0, outputTokens: 0, cacheWriteTokens: 1_000_000 })).toBe(3_000_000);
        expect(costMicros(row('x', 'm', 1 * USD, 2 * USD), { inputTokens: 0, outputTokens: 0, cachedInputTokens: 500_000 })).toBe(500_000);
    });
    it('rounds to the nearest micro and never goes negative or NaN', () => {
        // One token at $0.075 per million is 0.075 micros
        expect(costMicros(TABLE[5], { inputTokens: 1, outputTokens: 0, cachedInputTokens: 1 })).toBe(1);
        expect(costMicros(TABLE[5], { inputTokens: 0, outputTokens: 0, cachedInputTokens: 6 })).toBe(0);
        expect(costMicros(TABLE[5], { inputTokens: 0, outputTokens: 0, cachedInputTokens: 7 })).toBe(1);
        expect(costMicros(TABLE[0], { inputTokens: -5, outputTokens: Number.NaN, cachedInputTokens: Number.POSITIVE_INFINITY })).toBe(0);
        expect(costMicros(TABLE[0], { inputTokens: 1.9, outputTokens: 0 })).toBe(2);
    });
    it('a billion tokens of the dearest model stays an exact integer', () => {
        const fable = row('anthropic', 'claude-fable-5-1', 10 * USD, 50 * USD, 0.25 * USD, 12.5 * USD);
        expect(costMicros(fable, { inputTokens: 1_000_000_000, outputTokens: 1_000_000_000 })).toBe(60_000_000_000);
    });
    it('capability routes use the same arithmetic, and still have no cost without a price', () => {
        const route = (i: number | null, o: number | null) => ({ input_price_micros_per_mtok: i, output_price_micros_per_mtok: o }) as any;
        expect(computeCostMicros(route(2 * USD, 10 * USD), { inputTokens: 1000, outputTokens: 500 })).toBe(7000);
        expect(computeCostMicros(route(null, 10 * USD), { inputTokens: 1000, outputTokens: 500 })).toBe(5000);
        expect(computeCostMicros(route(null, null), { inputTokens: 1000, outputTokens: 500 })).toBeNull();
    });
});

describe('findPrice', () => {
    it('matches the model ID exactly, ignoring case and a models/ or provider/ prefix', () => {
        expect(findPrice(TABLE, 'claude-sonnet-5-5')?.model).toBe('claude-sonnet-5-5');
        expect(findPrice(TABLE, 'Claude-Sonnet-5-5')?.model).toBe('claude-sonnet-5-5');
        expect(findPrice(TABLE, 'models/gemini-4-neon')?.model).toBe('gemini-4-neon');
        expect(findPrice(TABLE, 'anthropic/claude-opus-5-5')?.model).toBe('claude-opus-5-5');
        expect(findPrice(TABLE, 'google/gemini-4-neon')?.provider).toBe('google');
    });
    it('a version suffix is priced by the row it extends', () => {
        expect(findPrice(TABLE, 'claude-haiku-4-5-20251001')?.model).toBe('claude-haiku-4-5');
        expect(findPrice(TABLE, 'claude-opus-5-5[1m]')?.model).toBe('claude-opus-5-5');
        expect(findPrice(TABLE, 'claude-sonnet-5-5@20261001')?.model).toBe('claude-sonnet-5-5');
        expect(findPrice(TABLE, 'gemini-3.1-pro-preview-09-2026')?.model).toBe('gemini-3.1-pro-preview');
        expect(findPrice(TABLE, 'gemini-3.8-flash-latest')?.model).toBe('gemini-3.8-flash');
        expect(findPrice(TABLE, 'gemini-3.8-flash-001')?.model).toBe('gemini-3.8-flash');
        expect(findPrice(TABLE, 'gemini-4-neon-2026-12-04')?.model).toBe('gemini-4-neon');
        expect(findPrice(TABLE, 'gemini-4-neon-2026-12')).toBeNull();
        expect(findPrice(TABLE, 'gemini-3.8-flash-preview-09-2026')?.model).toBe('gemini-3.8-flash');
    });
    it('a different model is never priced by a shorter name it happens to start with', () => {
        // claude-opus-5-5 has its own row; a new claude-opus-5-7 has none and must not fall to claude-opus-5
        expect(findPrice(TABLE, 'claude-opus-5-5')?.inputPriceMicrosPerMtok).toBe(4 * USD);
        expect(findPrice(TABLE, 'claude-opus-5-7')).toBeNull();
        expect(findPrice(TABLE, 'gemini-3.8-flash-lite')).toBeNull();
        expect(findPrice(TABLE, 'gemini-3.8-flash-preview-tts')).toBeNull();
        expect(findPrice(TABLE, 'claude-sonnet-5-5:free')).toBeNull();
        expect(findPrice(TABLE, 'gemini-4-neon-pro')).toBeNull();
        expect(findPrice(TABLE, 'claude-sonnet-5-55')).toBeNull();
        expect(findPrice(TABLE, 'gpt-6.1-sol')).toBeNull();
        expect(findPrice(TABLE, '')).toBeNull();
        expect(findPrice(TABLE, 'not a model')).toBeNull();
    });
    it('a provider narrows the search; the same ID under two providers is ambiguous without one', () => {
        const both = [...TABLE, row('openrouter', 'claude-sonnet-5-5', 2.2 * USD, 11 * USD)];
        expect(findPrice(both, 'claude-sonnet-5-5')).toBeNull();
        expect(findPrice(both, 'claude-sonnet-5-5', 'anthropic')?.inputPriceMicrosPerMtok).toBe(2 * USD);
        expect(findPrice(both, 'claude-sonnet-5-5', 'openrouter')?.inputPriceMicrosPerMtok).toBe(2.2 * USD);
        expect(findPrice(both, 'openrouter/claude-sonnet-5-5')?.provider).toBe('openrouter');
        // The names the adapters use
        expect(findPrice(TABLE, 'claude-sonnet-5-5', 'claude')?.provider).toBe('anthropic');
        expect(findPrice(TABLE, 'gemini-4-neon', 'gemini')?.provider).toBe('google');
        expect(findPrice(TABLE, 'gemini-4-neon', 'anthropic')).toBeNull();
        expect(priceProvider(' Google-Vertex ')).toBe('google');
    });
    it('a given provider and a prefix on the ID must agree', () => {
        expect(findPrice(TABLE, 'anthropic/claude-sonnet-5-5', 'google')).toBeNull();
        // Even when the other provider has a row for that very model ID (Claude on Google's cloud)
        const vertex = [...TABLE, row('google', 'claude-sonnet-5-5', 2.2 * USD, 11 * USD)];
        expect(findPrice(vertex, 'claude-sonnet-5-5', 'google')?.inputPriceMicrosPerMtok).toBe(2.2 * USD);
        expect(findPrice(vertex, 'anthropic/claude-sonnet-5-5', 'google')).toBeNull();
        expect(findPrice(TABLE, 'google/gemini-4-neon', 'anthropic')).toBeNull();
        expect(findPrice(TABLE, 'anthropic/claude-sonnet-5-5', 'claude')?.provider).toBe('anthropic');
        expect(findPrice(TABLE, 'anthropic/claude-sonnet-5-5', 'anthropic')?.provider).toBe('anthropic');
    });
    it('OpenRouter rows hold the whole upstream/model ID and are matched whole', () => {
        const table = [...TABLE, row('openrouter', 'qwen/qwen3-coder', 0.2 * USD, 0.8 * USD), row('openrouter', 'anthropic/claude-sonnet-5-5', 2.2 * USD, 11 * USD),
            row('openrouter', 'qwen3-coder', 9 * USD, 9 * USD)];
        expect(findPrice(table, 'qwen/qwen3-coder', 'openrouter')?.inputPriceMicrosPerMtok).toBe(0.2 * USD);
        expect(findPrice(table, 'openrouter/qwen/qwen3-coder')?.inputPriceMicrosPerMtok).toBe(0.2 * USD);
        expect(findPrice(table, 'Qwen/Qwen3-Coder-20261001', 'openrouter')?.model).toBe('qwen/qwen3-coder');
        // The upstream's name is part of the ID there, not a provider to disagree with
        expect(findPrice(table, 'anthropic/claude-sonnet-5-5', 'openrouter')?.inputPriceMicrosPerMtok).toBe(2.2 * USD);
        // The same ID asked of Anthropic is Anthropic's own row
        expect(findPrice(table, 'anthropic/claude-sonnet-5-5')?.inputPriceMicrosPerMtok).toBe(2 * USD);
        // Another upstream's model of the same name, and a :free variant, are other rows
        expect(findPrice(table, 'alibaba/qwen3-coder', 'openrouter')).toBeNull();
        expect(findPrice(table, 'qwen/qwen3-coder:free', 'openrouter')).toBeNull();
        expect(findPrice(table, 'qwen/qwen3-coder', 'anthropic')).toBeNull();
        expect(priceOf('qwen/qwen3-coder', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, table, 'openrouter')).toBe(1_000_000);
    });
    it('normalizeModel refuses what is not one model ID', () => {
        expect(normalizeModel('  Models/Gemini-4-Neon ')).toEqual({ model: 'gemini-4-neon', provider: null, whole: 'gemini-4-neon' });
        expect(normalizeModel('anthropic/claude-opus-5-5')).toEqual({ model: 'claude-opus-5-5', provider: 'anthropic', whole: 'anthropic/claude-opus-5-5' });
        expect(normalizeModel('OpenRouter/Qwen/Qwen3-Coder')).toEqual({ model: 'qwen3-coder', provider: 'openrouter', whole: 'qwen/qwen3-coder' });
        expect(normalizeModel('openrouter/a/b/c')).toBeNull();
        expect(normalizeModel('bad provider/model')).toBeNull();
        expect(normalizeModel('a/b/c')).toBeNull();
        expect(normalizeModel('x'.repeat(200))).toBeNull();
        expect(normalizeModel("x'; DROP TABLE model_prices; --")).toBeNull();
    });
});

describe('priceOf', () => {
    it('the cost of a run in micro-USD, or null for a model with no price', () => {
        expect(priceOf('claude-sonnet-5-5', { inputTokens: 100_000, outputTokens: 20_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 50_000 }, TABLE))
            .toBe(200_000 + 200_000 + 100_000 + 125_000);
        expect(priceOf('gemini-4-neon', { inputTokens: 100_000, outputTokens: 20_000, cachedInputTokens: 400_000 }, TABLE)).toBe(300_000 + 300_000 + 60_000);
        expect(priceOf('claude-opus-5-7', { inputTokens: 100_000, outputTokens: 20_000 }, TABLE)).toBeNull();
        expect(priceOf('claude-sonnet-5-5', { inputTokens: 100_000, outputTokens: 0 }, [])).toBeNull();
    });
});

// The rows the migration ships: each parses, is priced in whole micros, and has what the docs promise
describe('the seeded prices (migration 109)', () => {
    const sql = readFileSync(join(__dirname, '../../src/db/migrations/109_model_prices.sql'), 'utf8');
    const seeded = [...sql.matchAll(/^\s*\('(anthropic|google)', '([^']+)',\s*(\d+)(?:::bigint)?,\s*(\d+)(?:::bigint)?,\s*(\d+)(?:::bigint)?,\s*(\d+|NULL)(?:::bigint)?,\s*'((?:[^']|'')*)'\)/gm)]
        .map(m => ({ ...row(m[1], m[2], Number(m[3]), Number(m[4]), Number(m[5]), m[6] === 'NULL' ? null : Number(m[6])), note: m[7] }));

    it('has the Claude and Gemini models a box can run on an API key, each once', () => {
        expect(seeded.length).toBe(25);
        expect(new Set(seeded.map(s => `${s.provider}/${s.model}`)).size).toBe(seeded.length);
        for (const m of ['claude-fable-5-2', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']) expect(findPrice(seeded, m)?.provider, m).toBe('anthropic');
        for (const m of ['gemini-4-carbon', 'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.1-pro-preview']) expect(findPrice(seeded, m)?.provider, m).toBe('google');
        // Every ID is one the table can match
        for (const s of seeded) expect(normalizeModel(s.model), s.model).toEqual({ model: s.model, provider: null, whole: s.model });
    });
    it('carries the list prices read on 2026-12-04', () => {
        const usd = (m: string) => { const p = findPrice(seeded, m)!; return [p.inputPriceMicrosPerMtok, p.outputPriceMicrosPerMtok, p.cachedInputPriceMicrosPerMtok, p.cacheWritePriceMicrosPerMtok].map(v => v === null ? null : v / USD); };
        expect(usd('claude-fable-5-2')).toEqual([8, 40, 0.2, 10]);
        expect(usd('claude-opus-5-5')).toEqual([4, 20, 0.2, 5]);
        expect(usd('claude-sonnet-5-5')).toEqual([2, 10, 0.1, 2.5]);
        expect(usd('claude-haiku-5-5')).toEqual([0.1, 0.5, 0.01, 0.125]);
        expect(usd('claude-haiku-4-5-20251001')).toEqual([1, 5, 0.1, 1.25]);
        expect(usd('gemini-4-carbon')).toEqual([4, 20, 0.2, null]);
        expect(usd('gemini-4-neon')).toEqual([3, 15, 0.15, null]);
        expect(usd('gemini-4-hydrogen')).toEqual([1.5, 7.5, 0.075, null]);
        expect(usd('gemini-3.8-flash')).toEqual([0.75, 3.75, 0.075, null]);
        expect(sql).toContain("DATE '2026-12-04', 'seed'");
        expect(sql).toContain('https://platform.claude.com/docs/en/about-claude/pricing');
        expect(sql).toContain('https://ai.google.dev/gemini-api/docs/pricing');
    });
    it('output costs more than input, a cache read less, a cache write more; tiered or dated prices say so', () => {
        for (const s of seeded) {
            expect(s.outputPriceMicrosPerMtok, s.model).toBeGreaterThan(s.inputPriceMicrosPerMtok);
            expect(s.cachedInputPriceMicrosPerMtok!, s.model).toBeLessThan(s.inputPriceMicrosPerMtok);
            if (s.cacheWritePriceMicrosPerMtok !== null) expect(s.cacheWritePriceMicrosPerMtok, s.model).toBeGreaterThan(s.inputPriceMicrosPerMtok);
            expect(s.note.length, s.model).toBeGreaterThan(0);
        }
        expect(seeded.find(s => s.model === 'claude-haiku-5-5')!.note).toContain('100,000 tokens');
        expect(seeded.find(s => s.model === 'gemini-3.1-pro-preview')!.note).toContain('200,000 tokens');
        expect(seeded.find(s => s.model === 'gemini-3.8-flash')!.note).toContain('2027-01-01');
    });
});
