import { setupTestApp, authedUser, createServer, cleanDatabase } from '../helpers';
import { generateUlid } from '../../src/utils/ulid';
import { bookLiveUsage } from '../../src/lib/agent-usage';

/**
 * Hosted agents in the usage ledger (lib/agent-usage.ts, migration 110, docs/budgets.md): a host
 * reports a run's tokens by model and kind, each run has one priced row per model, and tokens
 * with no split are kept as unpriced, never as free.
 */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let owner: Awaited<ReturnType<typeof authedUser>>;
let serverId: string;
let channelId: string;
let hostId: string;
let hostAuth: { Authorization: string };
let agent: { botId: string; profileId: string };

// Prices chosen so every kind shows in the cost: $1 in, $2 out, $0.10 cached, $1.25 cache write, per million
const PRICE = { input: 1_000_000, output: 2_000_000, cached: 100_000, write: 1_250_000 };

const claim = () => ctx.request.get('/agent-hosts/@me/runs/next?wait=0').set(hostAuth);
const beat = (c: any, body: object) => ctx.request.post(`/agent-hosts/@me/runs/${c.run.id}/heartbeat`).set(hostAuth).send({ claimToken: c.run.claimToken, ...body });
const complete = (c: any, body: object) => ctx.request.post(`/agent-hosts/@me/runs/${c.run.id}/complete`).set(hostAuth).send({ claimToken: c.run.claimToken, ...body });
const fail = (c: any, body: object) => ctx.request.post(`/agent-hosts/@me/runs/${c.run.id}/fail`).set(hostAuth).send({ claimToken: c.run.claimToken, error: 'cli_failed', ...body });
const ledger = async (runId: string) => (await ctx.db.query(
    `SELECT model, usage_kind, provider, capability, input_tokens::bigint AS input, output_tokens::bigint AS output, cached_input_tokens::bigint AS cached,
            cache_write_tokens::bigint AS write, unsplit_tokens::bigint AS unsplit, cost_micros, price, btrim(agent_session_id) AS session
     FROM ai_usage_events WHERE agent_run_id = $1 ORDER BY usage_kind, model`, [runId])).rows
    .map((r: any) => ({ ...r, input: Number(r.input), output: Number(r.output), cached: Number(r.cached), write: Number(r.write), unsplit: Number(r.unsplit), cost_micros: r.cost_micros === null ? null : Number(r.cost_micros) }));

/** A fresh session and one claimed run for the agent. */
async function wake(): Promise<{ sessionId: string; c: any }> {
    await ctx.db.query(`UPDATE agent_runs SET status = 'succeeded', finished_at = NOW() WHERE status = 'claimed'`);
    await ctx.db.query(`UPDATE agent_sessions SET state = 'ended', ended_at = NOW() WHERE state <> 'ended'`);
    const sessionId = generateUlid();
    await ctx.db.query(
        `INSERT INTO agent_sessions (id, server_id, channel_id, bot_id, profile_id, started_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [sessionId, serverId, channelId, agent.botId, agent.profileId, owner.userId]);
    expect((await ctx.request.post(`/channels/${channelId}/messages`).set(owner.auth).send({ content: '@pricer go' })).status).toBe(201);
    const c = await claim();
    expect(c.status, JSON.stringify(c.body)).toBe(200);
    return { sessionId, c: c.body };
}

beforeAll(async () => {
    ctx = await setupTestApp();
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'usageowner');
    const server = await createServer(ctx.request, owner.auth, 'Usage Server');
    serverId = server.serverId;
    channelId = server.generalChannelId;
    await ctx.db.query('UPDATE channels SET bot_rate_limit = 100000 WHERE id = $1', [channelId]);
    const host = await ctx.request.post(`/servers/${serverId}/agent-hosts`).set(owner.auth).send({ name: 'pc' });
    hostId = host.body.host.id;
    hostAuth = { Authorization: `AgentHost ${host.body.token}` };
    const bot = await ctx.request.post(`/servers/${serverId}/bots`).set(owner.auth).send({ username: 'pricer' });
    expect((await ctx.request.post(`/channels/${channelId}/bots/${bot.body.id}`).set(owner.auth)).status).toBe(201);
    const profile = await ctx.request.post(`/servers/${serverId}/agent-profiles`).set(owner.auth)
        .send({ hostModeAck: true, name: 'pricer', botId: bot.body.id, hostId, adapter: 'claude', workdirAlias: 'agora' });
    expect(profile.status, JSON.stringify(profile.body)).toBe(201);
    await ctx.db.query(`UPDATE agent_profiles SET auth_mode = 'api_key', api_key_env = 'ANTHROPIC_API_KEY', model = 'usage-test-model' WHERE id = $1`, [profile.body.id]);
    agent = { botId: bot.body.id, profileId: profile.body.id };
});
afterAll(async () => { await ctx.close(); });
beforeEach(async () => {
    await ctx.db.query(`DELETE FROM model_prices WHERE model LIKE 'usage-test-%'`);
    await ctx.db.query(
        `INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok, cached_input_price_micros_per_mtok, cache_write_price_micros_per_mtok, checked_on)
         VALUES ($1, 'anthropic', 'usage-test-model', $2, $3, $4, $5, '2026-12-04')`,
        [generateUlid(), PRICE.input, PRICE.output, PRICE.cached, PRICE.write]);
});

describe('a run reported with a split', () => {
    it('gets one priced row per model, with the price it was computed from', async () => {
        const { sessionId, c } = await wake();
        const usage = [
            { model: 'usage-test-model', inputTokens: 1_000_000, outputTokens: 500_000, cachedInputTokens: 10_000_000, cacheWriteTokens: 400_000 },
            { model: 'usage-test-unlisted', inputTokens: 2_000, outputTokens: 300, cachedInputTokens: 0, cacheWriteTokens: 0 },
        ];
        const total = 1_000_000 + 500_000 + 10_000_000 + 400_000 + 2_300;
        expect((await complete(c, { tokensUsed: total, usage })).status).toBe(200);

        const rows = await ledger(c.run.id);
        expect(rows.map((r: any) => [r.model, r.usage_kind])).toEqual([['usage-test-model', 'split'], ['usage-test-unlisted', 'split']]);
        const [listed, unlisted] = rows;
        // $1 + $1 + $1 + $0.50
        expect(listed).toMatchObject({ provider: 'anthropic', capability: 'agent', input: 1_000_000, output: 500_000, cached: 10_000_000, write: 400_000, unsplit: 0, cost_micros: 3_500_000, session: sessionId });
        expect(listed.price).toMatchObject({ provider: 'anthropic', model: 'usage-test-model', inputPriceMicrosPerMtok: PRICE.input, outputPriceMicrosPerMtok: PRICE.output,
            cachedInputPriceMicrosPerMtok: PRICE.cached, cacheWritePriceMicrosPerMtok: PRICE.write, checkedOn: '2026-12-04' });
        // A model with no row in the table has no cost: unpriced, not free
        expect(unlisted).toMatchObject({ input: 2_000, output: 300, cost_micros: null, price: null });
        // The session's own count is the total, as before
        expect(Number((await ctx.db.query('SELECT tokens_used FROM agent_sessions WHERE id = $1', [sessionId])).rows[0].tokens_used)).toBe(total);
    });

    it('is cumulative: heartbeats update the row, and an older or repeated report changes nothing', async () => {
        const { c } = await wake();
        const at = (input: number, output: number) => [{ model: 'usage-test-model', inputTokens: input, outputTokens: output, cachedInputTokens: 0, cacheWriteTokens: 0 }];
        expect((await beat(c, { tokensUsed: 3_000, usage: at(2_000, 1_000) })).body.cancel).toBe(false);
        expect(await ledger(c.run.id)).toMatchObject([{ input: 2_000, output: 1_000, cost_micros: 4_000 }]);
        // A late, lower report
        await beat(c, { tokensUsed: 1_500, usage: at(1_000, 500) });
        expect(await ledger(c.run.id)).toMatchObject([{ input: 2_000, output: 1_000, cost_micros: 4_000 }]);
        expect((await complete(c, { tokensUsed: 9_000, usage: at(6_000, 3_000) })).status).toBe(200);
        const rows = await ledger(c.run.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ input: 6_000, output: 3_000, cost_micros: 12_000, unsplit: 0 });
    });

    it('a model that changes its spelling between a heartbeat and the completion is not counted twice', async () => {
        const { c } = await wake();
        const at = (model: string, input: number, output: number) => [{ model, inputTokens: input, outputTokens: output, cachedInputTokens: 0, cacheWriteTokens: 0 }];
        expect((await beat(c, { tokensUsed: 3_000, usage: at('usage-test-model', 2_000, 1_000) })).status).toBe(200);
        expect((await beat(c, { tokensUsed: 4_500, usage: at('usage-test-model[1m]', 3_000, 1_500) })).status).toBe(200);
        let rows = await ledger(c.run.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ model: 'usage-test-model[1m]', usage_kind: 'split', input: 3_000, output: 1_500, unsplit: 0, cost_micros: 6_000 });
        // A late, lower heartbeat under the old name, while the run is still going: strictly older, so it adds nothing
        expect((await beat(c, { tokensUsed: 3_000, usage: at('usage-test-model', 2_000, 1_000) })).status).toBe(200);
        rows = await ledger(c.run.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ model: 'usage-test-model[1m]', usage_kind: 'split', input: 3_000, output: 1_500, unsplit: 0, cost_micros: 6_000 });
        // The completion repeats the larger snapshot: still the one row and its cost
        expect((await complete(c, { tokensUsed: 4_500, usage: at('usage-test-model[1m]', 3_000, 1_500) })).status).toBe(200);
        expect(await ledger(c.run.id)).toMatchObject([{ model: 'usage-test-model[1m]', input: 3_000, output: 1_500, cost_micros: 6_000 }]);
    });

    it('huge counts never fail the request: caps on every kind, the excess kept as unsplit tokens', async () => {
        const { c } = await wake();
        const big = 9_000_000_000_000_000;
        const res = await complete(c, { usage: [{ model: 'usage-test-model', inputTokens: 3_000_000_000, outputTokens: 10, cachedInputTokens: big, cacheWriteTokens: big }] });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        const rows = await ledger(c.run.id);
        expect(rows[0]).toMatchObject({ usage_kind: 'split', input: 1_000_000_000, output: 10, cached: 1e12, write: 1e12, unsplit: 0 });
        expect(Number.isSafeInteger(rows[0].cost_micros)).toBe(true);
        // 2e9 cut off the input, and 2 x (9e15 - 1e12) off the cache kinds: more than a safe integer, so held at the largest one
        expect(rows[1]).toMatchObject({ usage_kind: 'total', unsplit: Number.MAX_SAFE_INTEGER, cost_micros: null });
        // With no total reported, a cut-off is not lost either
        const again = await wake();
        expect((await complete(again.c, { usage: [{ model: 'usage-test-model', inputTokens: 3_000_000_000, outputTokens: 10 }] })).status).toBe(200);
        expect(await ledger(again.c.run.id)).toMatchObject([{ usage_kind: 'split', input: 1_000_000_000 }, { usage_kind: 'total', unsplit: 2_000_000_000 }]);
    });

    it('keeps its cost when the price table changes afterwards', async () => {
        const { c } = await wake();
        await complete(c, { tokensUsed: 2_000_000, usage: [{ model: 'usage-test-model', inputTokens: 1_000_000, outputTokens: 1_000_000 }] });
        await ctx.db.query(`UPDATE model_prices SET input_price_micros_per_mtok = 9000000, output_price_micros_per_mtok = 9000000 WHERE model = 'usage-test-model'`);
        const [row] = await ledger(c.run.id);
        expect(row.cost_micros).toBe(3_000_000);
        expect(row.price.inputPriceMicrosPerMtok).toBe(PRICE.input);
    });

    it('takes the profile\'s model when the host names none, and files a failed run too', async () => {
        const { c } = await wake();
        expect((await fail(c, { message: 'boom', tokensUsed: 1_500, usage: [{ model: null, inputTokens: 1_000, outputTokens: 500 }] })).status).toBe(200);
        expect(await ledger(c.run.id)).toMatchObject([{ model: 'usage-test-model', usage_kind: 'split', input: 1_000, output: 500, cost_micros: 2_000 }]);
    });
});

describe('a run reported without a split', () => {
    it('from a host older than the split: the total alone is accepted and booked as unpriced', async () => {
        const { sessionId, c } = await wake();
        expect((await beat(c, { tokensUsed: 40_000 })).status).toBe(200);
        expect((await complete(c, { tokensUsed: 70_000 })).status).toBe(200);
        const rows = await ledger(c.run.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ model: 'usage-test-model', usage_kind: 'total', input: 0, output: 0, unsplit: 70_000, cost_micros: null, price: null });
        expect(Number((await ctx.db.query('SELECT tokens_used FROM agent_sessions WHERE id = $1', [sessionId])).rows[0].tokens_used)).toBe(70_000);
    });

    it('part split, part not: what the split does not account for stays unpriced; a full split later removes it', async () => {
        const { c } = await wake();
        const split = [{ model: 'usage-test-model', inputTokens: 1_000, outputTokens: 1_000 }];
        await beat(c, { tokensUsed: 5_000 });
        expect(await ledger(c.run.id)).toMatchObject([{ usage_kind: 'total', unsplit: 5_000 }]);
        await beat(c, { tokensUsed: 5_000, usage: split });
        expect(await ledger(c.run.id)).toMatchObject([{ usage_kind: 'split', input: 1_000, cost_micros: 3_000 }, { usage_kind: 'total', unsplit: 3_000, cost_micros: null }]);
        await complete(c, { tokensUsed: 5_000, usage: [{ model: 'usage-test-model', inputTokens: 3_000, outputTokens: 2_000 }] });
        expect(await ledger(c.run.id)).toMatchObject([{ usage_kind: 'split', input: 3_000, output: 2_000, cost_micros: 7_000 }]);
    });

    it('a run that reports nothing writes nothing', async () => {
        const { c } = await wake();
        await complete(c, {});
        expect(await ledger(c.run.id)).toEqual([]);
    });

    it('refuses a malformed split', async () => {
        const { c } = await wake();
        expect((await beat(c, { tokensUsed: 10, usage: [{ model: 'x', inputTokens: -1, outputTokens: 1 }] })).status).toBe(400);
        expect((await beat(c, { tokensUsed: 10, usage: 'lots' })).status).toBe(400);
        expect((await beat(c, { tokensUsed: 10, usage: Array.from({ length: 17 }, () => ({ inputTokens: 1, outputTokens: 1 })) })).status).toBe(400);
    });
});

describe('a live terminal\'s report', () => {
    it('is one row per report: priced with a split, unpriced with a bare total', async () => {
        const { sessionId } = await wake();
        const s = { sessionId, serverId, channelId, adapter: 'claude', profileModel: 'usage-test-model' };
        await bookLiveUsage(ctx.db, s, 1_500, { model: null, inputTokens: 1_000, outputTokens: 500, cachedInputTokens: null, cacheWriteTokens: null });
        await bookLiveUsage(ctx.db, s, 900, { model: null, inputTokens: null, outputTokens: null, cachedInputTokens: null, cacheWriteTokens: null });
        const rows = (await ctx.db.query(
            `SELECT usage_kind, input_tokens::int AS input, output_tokens::int AS output, unsplit_tokens::int AS unsplit, cost_micros, agent_run_id
             FROM ai_usage_events WHERE agent_session_id = $1 AND agent_run_id IS NULL ORDER BY usage_kind`, [sessionId])).rows;
        expect(rows).toMatchObject([{ usage_kind: 'split', input: 1_000, output: 500, unsplit: 0, cost_micros: '2000' }, { usage_kind: 'total', unsplit: 900, cost_micros: null }]);
    });

    it('what the split does not account for is a separate unpriced row, never part of the priced one', async () => {
        const { sessionId } = await wake();
        await bookLiveUsage(ctx.db, { sessionId, serverId, channelId, adapter: 'claude', profileModel: 'usage-test-model' }, 2_000, { model: null, inputTokens: 1_000, outputTokens: 500, cachedInputTokens: null, cacheWriteTokens: null });
        const rows = (await ctx.db.query(
            `SELECT usage_kind, unsplit_tokens::int AS unsplit, cost_micros FROM ai_usage_events WHERE agent_session_id = $1 AND agent_run_id IS NULL ORDER BY usage_kind`, [sessionId])).rows;
        expect(rows).toMatchObject([{ usage_kind: 'split', unsplit: 0, cost_micros: '2000' }, { usage_kind: 'total', unsplit: 500, cost_micros: null }]);
    });

    it('opencode and oh-my-pi are priced from OpenRouter rows, by the whole model ID', async () => {
        await ctx.db.query(
            `INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok) VALUES ($1, 'openrouter', 'usage-test-up/usage-test-coder', 500000, 1500000)`, [generateUlid()]);
        const { sessionId } = await wake();
        await bookLiveUsage(ctx.db, { sessionId, serverId, channelId, adapter: 'opencode' }, 3_000, { model: 'usage-test-up/usage-test-coder', inputTokens: 2_000, outputTokens: 1_000, cachedInputTokens: 0, cacheWriteTokens: 0 });
        const row = (await ctx.db.query(`SELECT provider, model, cost_micros FROM ai_usage_events WHERE agent_session_id = $1 AND agent_run_id IS NULL`, [sessionId])).rows[0];
        expect(row).toMatchObject({ provider: 'openrouter', model: 'usage-test-up/usage-test-coder', cost_micros: '2500' });
    });
});

describe('the server\'s own usage summary', () => {
    it('does not mix hosted agents into the assistant\'s totals, and lists them on their own row', async () => {
        const { c } = await wake();
        // More than a row's integer columns hold: capped at a billion each, so that sums in SQL stay in range
        await complete(c, { tokensUsed: 5_000_000_000, usage: [{ model: 'usage-test-model', inputTokens: 2_000_000_000, outputTokens: 3_000_000_000 }] });
        expect(await ledger(c.run.id)).toMatchObject([{ input: 1_000_000_000, output: 1_000_000_000 }, { usage_kind: 'total', unsplit: 3_000_000_000 }]);
        // The assistant's summary must neither count hosted agents nor fail on them
        const summary = await ctx.request.get(`/servers/${serverId}/ai-config/usage`).set(owner.auth);
        expect(summary.status, JSON.stringify(summary.body)).toBe(200);
        expect(summary.body.total_input_tokens).toBeLessThan(1_000_000_000);
        const byCapability = await ctx.request.get(`/servers/${serverId}/ai/usage`).set(owner.auth);
        expect(byCapability.status, JSON.stringify(byCapability.body)).toBe(200);
        const agents = byCapability.body.capabilities.find((r: any) => r.capability === 'agent');
        expect(agents).toMatchObject({ inputTokens: expect.any(Number), outputTokens: expect.any(Number) });
        expect(agents.inputTokens).toBeGreaterThanOrEqual(1_000_000_000);
        expect(agents.costMicros).toBeGreaterThanOrEqual(3_000_000_000);
    });
});
