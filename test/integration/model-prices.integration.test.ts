import { setupTestApp, authedUser, cleanDatabase } from '../helpers';
import { listModelPrices, priceOf } from '../../src/lib/model-prices';

// The price table per model (docs/model-prices.md): /admin/model-prices and migration 109's rows
let ctx: Awaited<ReturnType<typeof setupTestApp>>;
type User = Awaited<ReturnType<typeof authedUser>>;
let admin: User;
let member: User;

// The table is instance-wide and seeded by its migration, which runs once per test database. So this
// file never empties it: it works on rows of its own providers ("zz-…") and removes exactly those.
// model_prices has no foreign key in either direction (cleanDatabase's TRUNCATE ... CASCADE leaves it
// alone, and a targeted DELETE cannot cascade).
const removeOwn = () => ctx.db.query(`DELETE FROM model_prices WHERE provider LIKE 'zz-%' OR model LIKE 'zz-%'`);
// A seeded row this file changed is put back as it was
let neonBefore: any;

beforeAll(async () => {
    ctx = await setupTestApp();
    neonBefore = (await ctx.db.query(`SELECT * FROM model_prices WHERE provider = 'google' AND model = 'gemini-4-neon'`)).rows[0];
});
afterAll(async () => {
    await removeOwn();
    if (neonBefore) {
        await ctx.db.query(
            `UPDATE model_prices SET input_price_micros_per_mtok = $2, output_price_micros_per_mtok = $3, cached_input_price_micros_per_mtok = $4,
                    cache_write_price_micros_per_mtok = $5, note = $6, source_url = $7, checked_on = $8, origin = $9, updated_by = NULL WHERE id = $1`,
            [neonBefore.id, neonBefore.input_price_micros_per_mtok, neonBefore.output_price_micros_per_mtok, neonBefore.cached_input_price_micros_per_mtok,
             neonBefore.cache_write_price_micros_per_mtok, neonBefore.note, neonBefore.source_url, neonBefore.checked_on, neonBefore.origin]);
    }
    await ctx.close();
});
beforeEach(async () => {
    await cleanDatabase(ctx.db);
    await removeOwn();
    admin = await authedUser(ctx.request, 'mp_admin');
    member = await authedUser(ctx.request, 'mp_member');
    await ctx.db.query('UPDATE users SET is_instance_admin = true WHERE id = $1', [admin.userId]);
});

const put = (user: User, body: Record<string, unknown>) => ctx.request.put('/admin/model-prices').set(user.auth).send(body);
const ROW = { provider: 'zz-test', model: 'zz-model-1', inputPriceMicrosPerMtok: 2_000_000, outputPriceMicrosPerMtok: 10_000_000 };

describe('the seeded prices', () => {
    test('the migration put the list prices in, marked as built in, with their source and date', async () => {
        const res = await ctx.request.get('/admin/model-prices').set(admin.auth);
        expect(res.status).toBe(200);
        const sonnet = res.body.prices.find((p: any) => p.provider === 'anthropic' && p.model === 'claude-sonnet-5-5');
        expect(sonnet).toMatchObject({ inputPriceMicrosPerMtok: 2_000_000, outputPriceMicrosPerMtok: 10_000_000, cachedInputPriceMicrosPerMtok: 100_000,
            cacheWritePriceMicrosPerMtok: 2_500_000, origin: 'seed', checkedOn: '2026-12-04', sourceUrl: 'https://platform.claude.com/docs/en/about-claude/pricing' });
        expect(sonnet.id).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
        const carbon = res.body.prices.find((p: any) => p.provider === 'google' && p.model === 'gemini-4-carbon');
        expect(carbon).toMatchObject({ inputPriceMicrosPerMtok: 4_000_000, outputPriceMicrosPerMtok: 20_000_000, cachedInputPriceMicrosPerMtok: 200_000,
            cacheWritePriceMicrosPerMtok: null, origin: 'seed', sourceUrl: 'https://ai.google.dev/gemini-api/docs/pricing' });
        expect(res.body.prices.filter((p: any) => p.origin === 'seed').length).toBeGreaterThanOrEqual(24);
        // Sorted by provider, then model
        const keys = res.body.prices.map((p: any) => `${p.provider}/${p.model}`);
        expect(keys).toEqual([...keys].sort());
    });

    test('a run is priced from the table as the database holds it', async () => {
        const prices = await listModelPrices(ctx.db);
        expect(priceOf('claude-sonnet-5-5', { inputTokens: 100_000, outputTokens: 20_000, cachedInputTokens: 1_000_000, cacheWriteTokens: 50_000 }, prices)).toBe(625_000);
        expect(priceOf('claude-haiku-4-5-20251001', { inputTokens: 1_000_000, outputTokens: 0 }, prices)).toBe(1_000_000);
        expect(priceOf('models/gemini-4-hydrogen', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, prices, 'gemini')).toBe(9_000_000);
        expect(priceOf('zz-no-such-model', { inputTokens: 1, outputTokens: 1 }, prices)).toBeNull();
    });
});

describe('/admin/model-prices', () => {
    test('instance admins only: a member can neither read nor change it, and a bot never', async () => {
        expect((await ctx.request.get('/admin/model-prices')).status).toBe(401);
        expect((await ctx.request.get('/admin/model-prices').set(member.auth)).status).toBe(403);
        expect((await put(member, ROW)).status).toBe(403);
        expect((await ctx.db.query(`SELECT 1 FROM model_prices WHERE provider = 'zz-test'`)).rows).toHaveLength(0);
        const seeded = (await ctx.request.get('/admin/model-prices').set(admin.auth)).body.prices[0];
        expect((await ctx.request.delete(`/admin/model-prices/${seeded.id}`).set(member.auth)).status).toBe(403);
        expect((await ctx.db.query('SELECT 1 FROM model_prices WHERE id = $1', [seeded.id])).rows).toHaveLength(1);
    });

    test('the database itself refuses a write by someone who is not an instance admin, and lets anyone signed in read', async () => {
        const client = await ctx.db.connect();
        const as = async (userId: string, fn: () => Promise<any>) => {
            await client.query('BEGIN');
            try {
                await client.query('SET LOCAL ROLE app_user');
                await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
                return await fn();
            } finally { await client.query('ROLLBACK'); }
        };
        try {
            const insert = () => client.query(
                `INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok) VALUES (gen_ulid(), 'zz-rls', 'm', 1, 2)`);
            await expect(as(member.userId, insert)).rejects.toThrow(/row-level security/);
            expect((await as(member.userId, () => client.query(`UPDATE model_prices SET input_price_micros_per_mtok = 0 WHERE provider = 'anthropic'`))).rowCount).toBe(0);
            expect((await as(member.userId, () => client.query(`DELETE FROM model_prices WHERE provider = 'anthropic'`))).rowCount).toBe(0);
            expect((await as(member.userId, () => client.query(`SELECT 1 FROM model_prices WHERE provider = 'anthropic'`))).rows.length).toBeGreaterThan(0);
            expect((await as(admin.userId, insert)).rowCount).toBe(1);
        } finally { client.release(); }
    });

    test('adds a row, normalising the provider and the model ID; the row is the owner\'s', async () => {
        const res = await put(admin, { ...ROW, provider: ' ZZ-Test ', model: 'Models/ZZ-Model-1', cachedInputPriceMicrosPerMtok: 100_000, cacheWritePriceMicrosPerMtok: null,
            note: '  for a test  ', sourceUrl: 'https://example.com/pricing', checkedOn: '2026-12-04' });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.price).toMatchObject({ provider: 'zz-test', model: 'zz-model-1', inputPriceMicrosPerMtok: 2_000_000, outputPriceMicrosPerMtok: 10_000_000,
            cachedInputPriceMicrosPerMtok: 100_000, cacheWritePriceMicrosPerMtok: null, note: 'for a test', sourceUrl: 'https://example.com/pricing',
            checkedOn: '2026-12-04', origin: 'owner' });
        const row = (await ctx.db.query(`SELECT updated_by FROM model_prices WHERE provider = 'zz-test' AND model = 'zz-model-1'`)).rows[0];
        expect(row.updated_by.trim()).toBe(admin.userId);
        const listed = (await ctx.request.get('/admin/model-prices').set(admin.auth)).body.prices.filter((p: any) => p.provider === 'zz-test');
        expect(listed).toHaveLength(1);
    });

    test('saving the same provider and model again replaces the row instead of adding a second', async () => {
        const first = await put(admin, ROW);
        const second = await put(admin, { ...ROW, inputPriceMicrosPerMtok: 3_000_000, note: 'raised' });
        expect(second.status).toBe(200);
        expect(second.body.price.id).toBe(first.body.price.id);
        expect(second.body.price).toMatchObject({ inputPriceMicrosPerMtok: 3_000_000, note: 'raised', cachedInputPriceMicrosPerMtok: null });
        expect((await ctx.db.query(`SELECT 1 FROM model_prices WHERE provider = 'zz-test'`)).rows).toHaveLength(1);
    });

    test('correcting a built-in row makes it the owner\'s, so a later release leaves it alone', async () => {
        const res = await put(admin, { provider: 'google', model: 'gemini-4-neon', inputPriceMicrosPerMtok: 3_500_000, outputPriceMicrosPerMtok: 16_000_000,
            cachedInputPriceMicrosPerMtok: 175_000 });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.price).toMatchObject({ id: neonBefore.id.trim(), origin: 'owner', inputPriceMicrosPerMtok: 3_500_000 });
        // What a later migration would run: only rows that are still built in
        await ctx.db.query(`UPDATE model_prices SET input_price_micros_per_mtok = 1 WHERE provider = 'google' AND model = 'gemini-4-neon' AND origin = 'seed'`);
        const now = (await ctx.db.query(`SELECT input_price_micros_per_mtok FROM model_prices WHERE id = $1`, [neonBefore.id])).rows[0];
        expect(Number(now.input_price_micros_per_mtok)).toBe(3_500_000);
    });

    test('refuses what is not a price row', async () => {
        const bad = async (body: Record<string, unknown>, error?: string) => {
            const res = await put(admin, body);
            expect(res.status, JSON.stringify(body)).toBe(400);
            if (error) expect(res.body.error).toBe(error);
        };
        await bad({ provider: 'zz-test', model: 'zz-model-1' });
        await bad({ ...ROW, inputPriceMicrosPerMtok: -1 });
        await bad({ ...ROW, inputPriceMicrosPerMtok: 1.5 });
        await bad({ ...ROW, outputPriceMicrosPerMtok: 'ten' });
        await bad({ ...ROW, provider: 'zz test' }, 'invalid_provider');
        await bad({ ...ROW, model: 'zz model' }, 'invalid_model');
        await bad({ ...ROW, model: 'a/b/c' }, 'invalid_model');
        await bad({ ...ROW, model: 'anthropic/zz-model-1' }, 'model_names_another_provider');
        await bad({ ...ROW, sourceUrl: 'http://example.com/' }, 'invalid_source_url');
        await bad({ ...ROW, sourceUrl: 'javascript:alert(1)' }, 'invalid_source_url');
        await bad({ ...ROW, checkedOn: '2026-13-45' }, 'invalid_date');
        await bad({ ...ROW, checkedOn: '2026-02-30' }, 'invalid_date');
        await bad({ ...ROW, checkedOn: 'yesterday' });
        expect((await ctx.db.query(`SELECT 1 FROM model_prices WHERE provider = 'zz-test'`)).rows).toHaveLength(0);
    });

    test('a model ID the table cannot hold, or a source address that grows too long, is a 400 and never a 500', async () => {
        // A lookup may carry a harness's "[1m]"; a stored row may not (the table's CHECK)
        const bracket = await put(admin, { ...ROW, model: 'zz-model-1[1m]' });
        expect(bracket.status, JSON.stringify(bracket.body)).toBe(400);
        expect(bracket.body).toEqual({ error: 'invalid_model' });
        // 499 characters as typed, more than 500 once the parser has percent-encoded the spaces
        const typed = `https://example.com/${'a b'.repeat(159)}`;
        expect(typed.length).toBeLessThanOrEqual(500);
        expect(new URL(typed).href.length).toBeGreaterThan(500);
        const long = await put(admin, { ...ROW, sourceUrl: typed });
        expect(long.status, JSON.stringify(long.body)).toBe(400);
        expect(long.body).toEqual({ error: 'invalid_source_url' });
        expect((await ctx.db.query(`SELECT 1 FROM model_prices WHERE provider = 'zz-test'`)).rows).toHaveLength(0);
    });

    test('an OpenRouter row keeps its upstream/model ID whole, and a run on OpenRouter is priced by it', async () => {
        const res = await put(admin, { provider: 'OpenRouter', model: 'ZZ-Up/ZZ-Model-2', inputPriceMicrosPerMtok: 200_000, outputPriceMicrosPerMtok: 800_000 });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.price).toMatchObject({ provider: 'openrouter', model: 'zz-up/zz-model-2', origin: 'owner' });
        // Written with the provider's own name in front, it is the same row
        const again = await put(admin, { provider: 'openrouter', model: 'openrouter/zz-up/zz-model-2', inputPriceMicrosPerMtok: 300_000, outputPriceMicrosPerMtok: 800_000 });
        expect(again.body.price.id).toBe(res.body.price.id);
        const prices = await listModelPrices(ctx.db);
        expect(priceOf('zz-up/zz-model-2', { inputTokens: 1_000_000, outputTokens: 1_000_000 }, prices, 'openrouter')).toBe(1_100_000);
        expect(priceOf('zz-up/zz-model-2', { inputTokens: 1_000_000, outputTokens: 0 }, prices, 'anthropic')).toBeNull();
        // Any other provider still refuses an ID that names someone else, and one with two slashes
        expect((await put(admin, { ...ROW, model: 'anthropic/zz-model-1' })).body).toEqual({ error: 'model_names_another_provider' });
        expect((await put(admin, { provider: 'openrouter', model: 'zz-a/zz-b/zz-c', inputPriceMicrosPerMtok: 1, outputPriceMicrosPerMtok: 1 })).body).toEqual({ error: 'invalid_model' });
    });

    test('removes a row; a second removal and a bad ID are answered plainly', async () => {
        const id = (await put(admin, ROW)).body.price.id;
        expect((await ctx.request.delete(`/admin/model-prices/${id}`).set(admin.auth)).body).toEqual({ deleted: true });
        expect((await ctx.request.delete(`/admin/model-prices/${id}`).set(admin.auth)).status).toBe(404);
        expect((await ctx.request.delete('/admin/model-prices/nope').set(admin.auth)).status).toBe(400);
        expect(priceOf('zz-model-1', { inputTokens: 1, outputTokens: 1 }, await listModelPrices(ctx.db))).toBeNull();
    });
});
