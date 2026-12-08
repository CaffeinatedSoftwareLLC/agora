import { setupTestApp, authedUser, createServer, joinViaInvite, cleanDatabase } from '../helpers';
import { signEdge } from '../../src/lib/boxes/contract';
import { rotateBoxTokens } from '../../src/lib/boxes/tokens';
import { generateUlid as ulid } from '../../src/utils/ulid';

/**
 * A budget per person (docs/budgets.md, lib/person-budget.ts, migration 111): the server's owner
 * gives a person an amount in dollars; each run is booked to a person; when their priced spend
 * reaches the amount, no run starts for them on any box until the owner raises or resets it.
 * Everything goes through the real routes and the boxes' own host claims.
 */

const EDGE_SECRET = '7c'.repeat(32);
process.env.AGORA_EDGE_SECRET = EDGE_SECRET;

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
type User = Awaited<ReturnType<typeof authedUser>>;
let owner: User, ann: User, ben: User, outsider: User;
let serverId: string;
let channelId: string;
let helperBotId: string;

interface Box { id: string; name: string; profileId: string; botId: string; hostAuth: Record<string, string>; botAuth: Record<string, string>; sessionId: string }
let annBox: Box, annBox2: Box, benBox: Box;

// $1 per million input and per million output tokens
const MODEL = 'pb-test-model';

async function makeBox(name: string, ownerId: string, model = MODEL, adapter = 'claude'): Promise<Box> {
    const res = await ctx.request.post(`/servers/${serverId}/boxes`).set(owner.auth)
        .send({ name, adapter, auth: 'api_key', apiKey: 'sk-test-1234567890', model, homeChannelId: channelId, ownerId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    const id = res.body.box.id as string;
    const t = await rotateBoxTokens(ctx.db, id);
    await ctx.db.query(`UPDATE agent_boxes SET state = 'running' WHERE id = $1`, [id]);
    const row = (await ctx.db.query(`SELECT btrim(b.profile_id) AS profile_id, btrim(p.bot_id) AS bot_id FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id WHERE b.id = $1`, [id])).rows[0];
    await ctx.request.post(`/channels/${channelId}/bots/${row.bot_id}`).set(owner.auth);
    return { id, name, profileId: row.profile_id, botId: row.bot_id, sessionId: '',
        hostAuth: { Authorization: `AgentHost ${t.hostToken}`, ...signEdge(EDGE_SECRET, id, t.generation) },
        botAuth: { Authorization: `Bot ${t.botToken}`, ...signEdge(EDGE_SECRET, id, t.generation) } };
}

const claim = (box: Box) => ctx.request.get('/agent-hosts/@me/runs/next?wait=0').set(box.hostAuth);
const complete = (box: Box, c: any, body: object) => ctx.request.post(`/agent-hosts/@me/runs/${c.run.id}/complete`).set(box.hostAuth).send({ claimToken: c.run.claimToken, ...body });
/** Tokens that cost exactly `micros` at $1 per million (half input, half output) */
const costing = (micros: number) => ({ tokensUsed: micros, usage: [{ model: MODEL, inputTokens: micros / 2, outputTokens: micros / 2, cachedInputTokens: 0, cacheWriteTokens: 0 }] });
async function post(who: User, box: Box, text = 'go'): Promise<void> {
    const res = await ctx.request.post(`/channels/${channelId}/messages`).set(who.auth).send({ content: `@${box.name} ${text}` });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
}
const setBudget = (limitMicros: number, userId: string, extra: object = {}, who: User = owner) =>
    ctx.request.put(`/servers/${serverId}/budgets/${userId}`).set(who.auth).send({ limitMicros, ...extra });
/** The budget notices posted since this test began */
let since = '';
const budgetNotices = async () => (await ctx.db.query(
    `SELECT content FROM messages WHERE channel_id = $1 AND system_event = 'agent_session' AND content LIKE '%was not woken%' AND id > $2 ORDER BY id`, [channelId, since])).rows.map((r: any) => r.content as string);
const ledgerOf = async (runId: string) => (await ctx.db.query(
    `SELECT btrim(user_id) AS user_id, usage_kind, cost_micros, unsplit_tokens FROM ai_usage_events WHERE agent_run_id = $1 ORDER BY usage_kind`, [runId])).rows;

/** A clean slate for each test: no budgets, no spend, one fresh live session per box. */
async function fresh() {
    await ctx.db.query(`TRUNCATE person_budgets, ai_usage_events CASCADE`);
    since = (await ctx.db.query(`SELECT COALESCE(max(id), '') AS id FROM messages`)).rows[0].id;
    await ctx.db.query(`UPDATE agent_runs SET status = 'succeeded', finished_at = NOW() WHERE status = 'claimed'`);
    await ctx.db.query(`UPDATE agent_sessions SET state = 'ended', ended_at = NOW() WHERE state <> 'ended'`);
    for (const box of [annBox, annBox2, benBox]) {
        box.sessionId = ulid();
        // Started by Ben: a run a bot causes still goes to the box's owner, not to whoever started the session
        await ctx.db.query(`INSERT INTO agent_sessions (id, server_id, channel_id, bot_id, profile_id, started_by) VALUES ($1, $2, $3, $4, $5, $6)`,
            [box.sessionId, serverId, channelId, box.botId, box.profileId, ben.userId]);
    }
}

beforeAll(async () => {
    ctx = await setupTestApp();
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'pbowner');
    ann = await authedUser(ctx.request, 'pbann');
    ben = await authedUser(ctx.request, 'pbben');
    outsider = await authedUser(ctx.request, 'pboutsider');
    const s = await createServer(ctx.request, owner.auth, 'Budgets');
    serverId = s.serverId; channelId = s.generalChannelId;
    await joinViaInvite(ctx.request, owner.auth, ann.auth, serverId);
    await joinViaInvite(ctx.request, owner.auth, ben.auth, serverId);
    await ctx.db.query('UPDATE channels SET bot_rate_limit = 100000 WHERE id = $1', [channelId]);
    // Ann and Ben may direct agents (DirectAgents), so their messages wake them
    const role = await ctx.request.post(`/servers/${serverId}/roles`).set(owner.auth).send({ name: 'Orchestrator', permissions: (1n << 29n).toString() });
    for (const u of [ann, ben]) expect((await ctx.request.put(`/servers/${serverId}/members/${u.userId}/roles/${role.body.id}`).set(owner.auth)).status).toBeLessThan(300);
    const bot = await ctx.request.post(`/servers/${serverId}/bots`).set(owner.auth).send({ username: 'pbhelper' });
    helperBotId = bot.body.id;
    await ctx.db.query(
        `INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok, checked_on) VALUES ($1, 'anthropic', $2, 1000000, 1000000, '2026-12-08')
         ON CONFLICT (provider, model) DO UPDATE SET input_price_micros_per_mtok = 1000000, output_price_micros_per_mtok = 1000000`,
        [ulid(), MODEL]);
    annBox = await makeBox('annbox', ann.userId);
    annBox2 = await makeBox('annboxtwo', ann.userId);
    benBox = await makeBox('benbox', ben.userId);
});
afterAll(async () => { await ctx.close(); });
beforeEach(fresh);

describe('who a run is booked to', () => {
    it('the person whose message woke it, on whoever\'s box; a bot\'s wake goes to the box\'s owner', async () => {
        await setBudget(5_000_000, ann.userId);
        await setBudget(5_000_000, ben.userId);
        // Ben wakes Ann's box: booked to Ben
        await post(ben, annBox);
        const c1 = await claim(annBox);
        expect(c1.status, JSON.stringify(c1.body)).toBe(200);
        expect((await complete(annBox, c1.body, costing(300_000))).status).toBe(200);
        expect(await ledgerOf(c1.body.run.id)).toEqual([{ user_id: ben.userId, usage_kind: 'split', cost_micros: '300000', unsplit_tokens: '0' }]);

        // A bot's message (a subtask brief) on the same box, in a session Ben started: booked to Ann, the box's owner
        const mid = ulid();
        await ctx.db.query(`INSERT INTO messages (id, channel_id, author_id, content) VALUES ($1, $2, $3, 'brief from an agent')`, [mid, channelId, helperBotId]);
        await ctx.db.query(`INSERT INTO agent_inbox (id, session_id, message_id, reason) VALUES ($1, $2, $3, 'delegate')`, [ulid(), annBox.sessionId, mid]);
        const c2 = await claim(annBox);
        expect(c2.status, JSON.stringify(c2.body)).toBe(200);
        expect((await complete(annBox, c2.body, costing(200_000))).status).toBe(200);
        expect((await ledgerOf(c2.body.run.id))[0]).toMatchObject({ user_id: ann.userId, cost_micros: '200000' });

        // What each sees: their own spend only
        const a = await ctx.request.get(`/servers/${serverId}/budgets`).set(ann.auth);
        expect(a.body.mine).toMatchObject({ spentMicros: 200_000, leftMicros: 4_800_000, limitMicros: 5_000_000, exhausted: false });
        const b = await ctx.request.get(`/servers/${serverId}/budgets`).set(ben.auth);
        expect(b.body.mine).toMatchObject({ spentMicros: 300_000 });
    });
});

describe('the stop', () => {
    it('stops a person at their budget on every box, says so once, and lifts when the owner raises it', async () => {
        expect((await setBudget(1_000_000, ann.userId)).status).toBe(200);
        await post(ann, annBox);
        const c = await claim(annBox);
        expect(c.status).toBe(200);
        // $1.50 on a $1.00 budget: the run in progress was not stopped (the overshoot)
        expect((await complete(annBox, c.body, costing(1_500_000))).status).toBe(200);

        await post(ann, annBox, 'again');
        expect((await claim(annBox)).status).toBe(204);
        // Her other box, and Ben's box: nothing starts for her anywhere in the server
        await post(ann, annBox2, 'other box');
        expect((await claim(annBox2)).status).toBe(204);
        await post(ann, benBox, 'his box');
        expect((await claim(benBox)).status).toBe(204);
        const said = await budgetNotices();
        expect(said).toHaveLength(3);
        expect(said[0]).toContain("annbox was not woken: pbann's budget on this server is used up ($1.50 of $1.00 since");
        expect(said[0]).toContain("the server's owner raises or resets pbann's budget");
        // A second poll with nothing new says nothing more; the messages are kept
        expect((await claim(annBox)).status).toBe(204);
        expect(await budgetNotices()).toHaveLength(3);
        expect((await ctx.db.query(`SELECT 1 FROM agent_inbox WHERE session_id = $1 AND acked_at IS NULL`, [annBox.sessionId])).rows).toHaveLength(1);
        expect((await ctx.request.get(`/servers/${serverId}/budgets`).set(ann.auth)).body.mine).toMatchObject({ exhausted: true, leftMicros: 0, spentMicros: 1_500_000 });

        // Ben, with no budget, is not held on her box
        await ctx.db.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE session_id = $1`, [annBox2.sessionId]);
        await post(ben, annBox2, 'mine');
        expect((await claim(annBox2)).status).toBe(200);

        // Raised by the owner: the held messages go, with no restart
        expect((await setBudget(5_000_000, ann.userId)).status).toBe(200);
        const again = await claim(annBox);
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        expect(again.body.inbox.map((m: any) => m.content)).toEqual(['@annbox again']);
        expect((await claim(benBox)).status).toBe(200);
    });

    it('a reset counts from now again', async () => {
        await setBudget(1_000_000, ann.userId);
        await post(ann, annBox);
        const c = await claim(annBox);
        await complete(annBox, c.body, costing(1_000_000));
        await post(ann, annBox, 'held');
        expect((await claim(annBox)).status).toBe(204);
        const reset = await setBudget(1_000_000, ann.userId, { reset: true });
        expect(reset.body.budget).toMatchObject({ spentMicros: 0, exhausted: false, period: 'none' });
        expect((await claim(annBox)).status).toBe(200);
    });

    it('monthly: only this calendar month (UTC) counts, and it says when it starts again', async () => {
        await setBudget(1_000_000, ann.userId, { period: 'monthly' });
        await ctx.db.query(`UPDATE person_budgets SET counted_from = NOW() - INTERVAL '70 days' WHERE user_id = $1`, [ann.userId]);
        await post(ann, annBox);
        const c = await claim(annBox);
        await complete(annBox, c.body, costing(1_200_000));
        // Last month's spend: in the ledger, not in this month's count
        await ctx.db.query(
            `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, message_id, provider, model, capability, cost_micros, created_at)
             VALUES ($1, $2, $3, $4, $5, 'anthropic', $6, 'agent', 9000000, date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' - INTERVAL '1 day')`,
            [ulid(), serverId, channelId, ann.userId, ulid(), MODEL]);
        const mine = (await ctx.request.get(`/servers/${serverId}/budgets`).set(ann.auth)).body.mine;
        const next = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() + 1, 1)).toISOString();
        expect(mine).toMatchObject({ period: 'monthly', spentMicros: 1_200_000, exhausted: true, resetsAt: next });
        await post(ann, annBox, 'held');
        expect((await claim(annBox)).status).toBe(204);
        expect((await budgetNotices())[0]).toContain(`$1.20 of $1.00 this month (UTC)`);
        expect((await budgetNotices())[0]).toContain(`It starts again on ${next.slice(0, 10)}`);
        // The same budget counted with no period takes in last month too
        const none = await setBudget(1_000_000, ann.userId, { period: 'none' });
        expect(none.body.budget).toMatchObject({ spentMicros: 10_200_000, resetsAt: null });
    });

    it('an older host\'s total-only report is booked to the person as unpriced and does not stop them by itself', async () => {
        await setBudget(1_000_000, ann.userId);
        await post(ann, annBox);
        const c = await claim(annBox);
        expect((await complete(annBox, c.body, { tokensUsed: 5_000_000 })).status).toBe(200);
        expect(await ledgerOf(c.body.run.id)).toEqual([{ user_id: ann.userId, usage_kind: 'total', cost_micros: null, unsplit_tokens: '5000000' }]);
        const mine = (await ctx.request.get(`/servers/${serverId}/budgets`).set(ann.auth)).body.mine;
        expect(mine).toMatchObject({ spentMicros: 0, unpricedTokens: 5_000_000, exhausted: false });
        await post(ann, annBox, 'again');
        expect((await claim(annBox)).status).toBe(200);
    });
});

describe('unpriced is not free', () => {
    it('a model with no price is refused for a person with a budget and allowed for one without', async () => {
        await ctx.db.query(`UPDATE agent_profiles SET model = 'pb-test-unlisted' WHERE id = $1`, [benBox.profileId]);
        try {
            await post(ben, benBox, 'no budget');
            const c = await claim(benBox);
            expect(c.status).toBe(200);
            await complete(benBox, c.body, {});
            await setBudget(5_000_000, ann.userId);
            await post(ann, benBox, 'with a budget');
            expect((await claim(benBox)).status).toBe(204);
            const [said] = await budgetNotices();
            expect(said).toContain('benbox was not woken: pbann has a budget on this server, and the model "pb-test-unlisted" has no price');
            expect(said).toContain('Admin → Model prices');
        } finally {
            await ctx.db.query(`UPDATE agent_profiles SET model = $2 WHERE id = $1`, [benBox.profileId, MODEL]);
        }
    });
});

describe('budgeted boxes run only in modes that count tokens', () => {
    const mode = (box: Box, sessionMode: string) => ctx.request.patch(`/servers/${serverId}/agent-profiles/${box.profileId}`).set(owner.auth).send({ sessionMode });
    const endSessions = () => ctx.db.query(`UPDATE agent_sessions SET state = 'ended', ended_at = NOW() WHERE state <> 'ended'`);

    it('the switch to a live mode with no token counts is refused while the box\'s owner has a budget', async () => {
        await endSessions();
        await setBudget(5_000_000, ann.userId);
        const refused = await mode(annBox, 'live');
        expect(refused.status).toBe(409);
        expect(refused.body).toMatchObject({ error: 'budget_needs_token_counts' });
        expect(refused.body.message).toContain('pbann');
        // Ben has no budget: his box may switch, and back
        expect((await mode(benBox, 'live')).status).toBe(200);
        expect((await mode(benBox, 'runs')).status).toBe(200);
    });

    it('a budget is refused for a person who owns a box in such a mode, naming the box', async () => {
        await endSessions();
        expect((await mode(benBox, 'live')).status).toBe(200);
        try {
            const refused = await setBudget(5_000_000, ben.userId);
            expect(refused.status).toBe(409);
            expect(refused.body).toMatchObject({ error: 'budget_needs_token_counts', boxes: ['benbox'] });
            expect(refused.body.message).toContain('"benbox"');
            // A budget he already had (the box came to him later) can still be raised: the notice's one action must work
            await ctx.db.query(`INSERT INTO person_budgets (server_id, user_id, limit_micros) VALUES ($1, $2, 1000000)`, [serverId, ben.userId]);
            expect((await setBudget(5_000_000, ben.userId)).status).toBe(200);
            await ctx.db.query(`TRUNCATE person_budgets`);
        } finally {
            expect((await mode(benBox, 'runs')).status).toBe(200);
        }
        expect((await setBudget(5_000_000, ben.userId)).status).toBe(200);
    });
});

describe('who sees and sets budgets', () => {
    it('a member reads their own only and sets none; the owner reads everyone\'s and sets, resets and clears each', async () => {
        expect((await setBudget(25_000_000, ann.userId)).status).toBe(200);
        expect((await setBudget(25_000_000, ben.userId)).status).toBe(200);
        // A member
        const own = await ctx.request.get(`/servers/${serverId}/budgets`).set(ben.auth);
        expect(own.status).toBe(200);
        expect(own.body).toEqual({ isOwner: false, mine: expect.objectContaining({ limitMicros: 25_000_000 }) });
        expect((await ctx.request.get(`/servers/${serverId}/budgets/${ann.userId}`).set(ben.auth)).status).toBe(403);
        expect((await ctx.request.get(`/servers/${serverId}/budgets/${ben.userId}`).set(ben.auth)).body.budget).toMatchObject({ limitMicros: 25_000_000 });
        expect((await setBudget(99_000_000, ben.userId, {}, ben)).status).toBe(403);
        expect((await setBudget(99_000_000, ann.userId, {}, ben)).status).toBe(403);
        expect((await ctx.request.delete(`/servers/${serverId}/budgets/${ann.userId}`).set(ben.auth)).status).toBe(403);
        // Not a member at all
        expect((await ctx.request.get(`/servers/${serverId}/budgets`).set(outsider.auth)).status).toBe(403);
        // The database's own row policy agrees: as Ben, only his row
        const client = await ctx.db.connect();
        try {
            await client.query('BEGIN');
            await client.query(`SET LOCAL ROLE app_user`);
            await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [ben.userId]);
            expect((await client.query(`SELECT btrim(user_id) AS u FROM person_budgets`)).rows).toEqual([{ u: ben.userId }]);
        } finally { await client.query('ROLLBACK'); client.release(); }
        // The owner
        const all = await ctx.request.get(`/servers/${serverId}/budgets`).set(owner.auth);
        expect(all.body.isOwner).toBe(true);
        expect(all.body.people.map((p: any) => [p.username, p.budget?.limitMicros ?? null])).toEqual([['pbann', 25_000_000], ['pbben', 25_000_000], ['pbowner', null]]);
        expect((await ctx.request.delete(`/servers/${serverId}/budgets/${ann.userId}`).set(owner.auth)).status).toBe(204);
        expect((await ctx.request.get(`/servers/${serverId}/budgets`).set(ann.auth)).body.mine).toBeNull();
        // Validation: a negative or fractional amount, an unknown period, a bot, a non-member
        expect((await setBudget(-1, ann.userId)).status).toBe(400);
        expect((await setBudget(1.5, ann.userId)).status).toBe(400);
        expect((await setBudget(1, ann.userId, { period: 'weekly' })).status).toBe(400);
        expect((await setBudget(1, helperBotId)).status).toBe(404);
        expect((await setBudget(1, outsider.userId)).status).toBe(404);
    });
});

// ─── Review findings on step 2 ───

/** Spend already in the ledger for a person, as if earlier runs had cost it */
const spent = (userId: string, micros: number) => ctx.db.query(
    `INSERT INTO ai_usage_events (id, server_id, channel_id, user_id, message_id, provider, model, capability, cost_micros)
     VALUES ($1, $2, $3, $4, $5, 'anthropic', $6, 'agent', $7)`, [ulid(), serverId, channelId, userId, ulid(), MODEL, micros]);
const lastMessageId = async () => (await ctx.db.query(`SELECT btrim(max(id)) AS id FROM messages WHERE channel_id = $1`, [channelId])).rows[0].id as string;

describe('the person is decided from the rows the run will actually take', () => {
    it('an invalid row of a person with no budget ahead of a used-up person\'s row does not let the used-up person\'s work through', async () => {
        await setBudget(1_000_000, ann.userId);
        await spent(ann.userId, 2_000_000);
        await post(ben, annBox, 'from ben');
        const bens = await lastMessageId();
        await post(ann, annBox, 'from ann');
        // Ben's message is deleted before the claim: the claim drops it
        await ctx.db.query(`UPDATE messages SET deleted_at = NOW() WHERE id = $1`, [bens]);
        const c = await claim(annBox);
        expect(c.status, JSON.stringify(c.body)).toBe(204);
        expect((await budgetNotices())[0]).toContain("pbann's budget on this server is used up");
    });

    it('an invalid row of a used-up person ahead of another person\'s row does not hold the session for ever', async () => {
        await setBudget(1_000_000, ann.userId);
        await spent(ann.userId, 2_000_000);
        await post(ann, annBox, 'from ann');
        const anns = await lastMessageId();
        await post(ben, annBox, 'from ben');
        await ctx.db.query(`UPDATE messages SET deleted_at = NOW() WHERE id = $1`, [anns]);
        const c = await claim(annBox);
        expect(c.status, JSON.stringify(c.body)).toBe(200);
        expect(c.body.inbox.map((m: any) => m.content)).toEqual(['@annbox from ben']);
        expect(await budgetNotices()).toEqual([]);
        const run = (await ctx.db.query(`SELECT btrim(booked_to) AS b FROM agent_runs WHERE id = $1`, [c.body.run.id])).rows[0];
        expect(run.b).toBe(ben.userId);
    });
});

describe('subtasks are booked to the person the parent run is booked to', () => {
    const subtask = (box: Box, parentSessionId: string, title: string) => ctx.request.post(`/channels/${channelId}/subtasks`).set(box.botAuth)
        .send({ parentSessionId, title, brief: `do ${title}` });
    const childOf = async (parentSessionId: string) => (await ctx.db.query(
        `SELECT btrim(id) AS id, btrim(booked_to) AS booked_to FROM agent_sessions WHERE parent_session_id = $1 ORDER BY id DESC LIMIT 1`, [parentSessionId])).rows[0];
    const bookedOf = async (runId: string) => (await ctx.db.query(`SELECT btrim(booked_to) AS b FROM agent_runs WHERE id = $1`, [runId])).rows[0].b;

    it('child and grandchild carry the person down, and the summary that wakes the parent is theirs too', async () => {
        await setBudget(5_000_000, ben.userId);
        // Ben wakes Ann's box: the parent run is Ben's
        await post(ben, annBox, 'split this up');
        const parent = await claim(annBox);
        expect(parent.status).toBe(200);
        const started = await subtask(annBox, annBox.sessionId, 'part one');
        expect(started.status, JSON.stringify(started.body)).toBe(201);
        const child = await childOf(annBox.sessionId);
        expect(child.booked_to).toBe(ben.userId);
        const childRun = await claim(annBox);
        expect(childRun.status, JSON.stringify(childRun.body)).toBe(200);
        expect(childRun.body.session.id).toBe(child.id);
        expect(await bookedOf(childRun.body.run.id)).toBe(ben.userId);
        // A subtask of the subtask: still Ben
        expect((await subtask(annBox, child.id, 'part one a')).status).toBe(201);
        const grandchild = await childOf(child.id);
        expect(grandchild.booked_to).toBe(ben.userId);
        const grandRun = await claim(annBox);
        expect(grandRun.body.session.id).toBe(grandchild.id);
        expect(await bookedOf(grandRun.body.run.id)).toBe(ben.userId);
        // The child's summary wakes the parent: booked to Ben, not to Ann (the box's owner)
        expect((await complete(annBox, childRun.body, { summary: 'done' })).status).toBe(200);
        expect((await complete(annBox, parent.body, {})).status).toBe(200);
        const again = await claim(annBox);
        expect(again.status, JSON.stringify(again.body)).toBe(200);
        expect(again.body.session.id).toBe(annBox.sessionId);
        expect(await bookedOf(again.body.run.id)).toBe(ben.userId);
    });

    it('a subtask is refused when the parent run\'s person has used up their budget', async () => {
        await setBudget(1_000_000, ben.userId);
        await post(ben, annBox, 'split this up');
        const parent = await claim(annBox);
        expect(parent.status).toBe(200);
        // The parent run spent it all meanwhile
        await spent(ben.userId, 1_500_000);
        const refused = await subtask(annBox, annBox.sessionId, 'part two');
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body).toMatchObject({ error: 'person_budget' });
        expect(refused.body.message).toContain('$1.50 of $1.00');
        expect(await childOf(annBox.sessionId)).toBeUndefined();
    });
});

describe('a box in a live mode that counts no tokens cannot be given to a budgeted person', () => {
    it('PATCH /boxes { ownerId } is refused naming the box, and changes nothing; in per-wake runs it is allowed', async () => {
        const live = await makeBox('benlive', ben.userId);
        const mode = (sessionMode: string) => ctx.request.patch(`/servers/${serverId}/agent-profiles/${live.profileId}`).set(owner.auth).send({ sessionMode });
        expect((await mode('live')).status).toBe(200);
        await setBudget(5_000_000, ann.userId);
        const give = () => ctx.request.patch(`/boxes/${live.id}`).set(owner.auth).send({ ownerId: ann.userId, confirm: 'benlive' });
        const refused = await give();
        expect(refused.status, JSON.stringify(refused.body)).toBe(409);
        expect(refused.body).toMatchObject({ error: 'budget_needs_token_counts' });
        expect(refused.body.message).toContain('"benlive"');
        const row = (await ctx.db.query(`SELECT btrim(owner_id) AS owner_id, owner_wipe_owed_at FROM agent_boxes WHERE id = $1`, [live.id])).rows[0];
        expect(row).toEqual({ owner_id: ben.userId, owner_wipe_owed_at: null });
        // Back on per-wake runs: it may be given to her
        expect((await mode('runs')).status).toBe(200);
        expect((await give()).status).toBe(200);
    });
});
