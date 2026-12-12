import { setupTestApp, authedUser, createServer, cleanDatabase } from '../helpers';
import { generateUlid } from '../../src/utils/ulid';

/**
 * Migration 114: row-level security on the twelve tables that app_user used to reach without any
 * boundary. Every check runs as app_user with app.current_user_id set, the way a request does.
 */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let a: Awaited<ReturnType<typeof authedUser>>;     // member of server A
let b: Awaited<ReturnType<typeof authedUser>>;     // member of server B
let sa: Awaited<ReturnType<typeof createServer>>;
let sb: Awaited<ReturnType<typeof createServer>>;
let botA: string, botA2: string, botB: string;     // two bots of server A, one of server B
let roleA: string, roleB: string;
let providerA: string, providerB: string;

async function bot(owner: typeof a, serverId: string, username: string, channelId?: string) {
    const res = await ctx.request.post(`/servers/${serverId}/bots`).set(owner.auth).send({ username });
    expect(res.status).toBe(201);
    if (channelId) expect((await ctx.request.post(`/channels/${channelId}/bots/${res.body.id}`).set(owner.auth)).status).toBe(201);
    return res.body.id as string;
}

/** Run fn as app_user for `userId` in a transaction that is always rolled back. */
async function as<T>(userId: string, fn: (q: (sql: string, params?: any[]) => Promise<any>) => Promise<T>): Promise<T> {
    const client = await ctx.db.connect();
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL ROLE app_user');
        await client.query(`SELECT set_config('app.current_user_id', $1, true)`, [userId]);
        return await fn((sql, params) => client.query(sql, params));
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
    }
}
/** The statement fails inside the transaction; this keeps the rollback from hiding it. */
const refused = async (userId: string, sql: string, params: any[] = []) =>
    expect(as(userId, q => q(sql, params))).rejects.toThrow(/row-level security|permission denied/);

beforeAll(async () => {
    ctx = await setupTestApp(); await cleanDatabase(ctx.db);
    a = await authedUser(ctx.request, 'rlsbalice');
    b = await authedUser(ctx.request, 'rlsbbob');
    sa = await createServer(ctx.request, a.auth, 'RlsbA');
    sb = await createServer(ctx.request, b.auth, 'RlsbB');
    botA = await bot(a, sa.serverId, 'RlsbBotA', sa.generalChannelId);
    botA2 = await bot(a, sa.serverId, 'RlsbBotA2');          // no access to the channel
    botB = await bot(b, sb.serverId, 'RlsbBotB', sb.generalChannelId);

    // Seed through the owner connection, which RLS does not touch
    const db = ctx.db;
    for (const [s, key] of [[sa, 'A'], [sb, 'B']] as const) {
        const id = generateUlid();
        await db.query(`INSERT INTO ai_providers (id, server_id, adapter, label) VALUES ($1, $2, 'ollama', $3)`, [id, s.serverId, `prov-${key}`]);
        if (key === 'A') providerA = id; else providerB = id;
        await db.query(`INSERT INTO ai_capability_routes (server_id, capability, provider_id, model) VALUES ($1, 'chat', $2, 'm')`, [s.serverId, id]);
        await db.query(`INSERT INTO ai_provider_config (server_id) VALUES ($1)`, [s.serverId]);
        await db.query(`INSERT INTO ai_decision_settings (server_id) VALUES ($1)`, [s.serverId]);
        await db.query(`INSERT INTO ai_model_agent_settings (server_id) VALUES ($1)`, [s.serverId]);
        await db.query(`INSERT INTO ai_voice_settings (server_id) VALUES ($1)`, [s.serverId]);
        await db.query(`INSERT INTO ai_usage_events (id, server_id, channel_id, message_id, provider, model) VALUES ($1, $2, $3, $4, 'ollama', 'm')`,
            [generateUlid(), s.serverId, s.generalChannelId, generateUlid()]);
        await db.query(`INSERT INTO ai_dispatch_log (message_id, bot_id) VALUES ($1, $2)`, [generateUlid(), key === 'A' ? botA : botB]);
    }
    roleA = sa.everyoneRoleId; roleB = sb.everyoneRoleId;
    await db.query(`INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1, $2, 1, 0)`, [sa.generalChannelId, roleA]);
    await db.query(`INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1, $2, 1, 0)`, [sb.generalChannelId, roleB]);
    await db.query(`INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1, $2, 1, 0)`, [sa.generalChannelId, a.userId]);
    await db.query(`INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1, $2, 1, 0)`, [sb.generalChannelId, b.userId]);
    const last = generateUlid();
    for (const [bt, ch] of [[botA, sa.generalChannelId], [botB, sb.generalChannelId]] as const) {
        await db.query(`INSERT INTO bot_read_cursors (bot_id, channel_id, last_read_id) VALUES ($1, $2, $3)`, [bt, ch, last]);
    }
});
afterAll(async () => { await ctx.close(); });

const count = async (userId: string, table: string, where = 'TRUE') =>
    Number((await as(userId, q => q(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`))).rows[0].n);

describe('server settings tables: members of the server only', () => {
    const tables = ['ai_providers', 'ai_capability_routes', 'ai_provider_config', 'ai_decision_settings',
        'ai_model_agent_settings', 'ai_voice_settings', 'ai_usage_events'];

    test.each(tables)('%s: a member sees their server\'s row, never another server\'s', async (table) => {
        expect(await count(a.userId, table, `server_id = '${sa.serverId}'`)).toBe(1);
        expect(await count(a.userId, table, `server_id = '${sb.serverId}'`)).toBe(0);
        expect(await count(b.userId, table, `server_id = '${sb.serverId}'`)).toBe(1);
        expect(await count(b.userId, table, `server_id = '${sa.serverId}'`)).toBe(0);
        expect(await count(a.userId, table)).toBe(1);
    });

    const writable = ['ai_providers', 'ai_capability_routes', 'ai_provider_config', 'ai_decision_settings',
        'ai_model_agent_settings', 'ai_voice_settings'];
    test.each(writable)('%s: a user of another server can neither change nor remove the row', async (table) => {
        const upd = await as(b.userId, q => q(`UPDATE ${table} SET updated_at = NOW() WHERE server_id = $1`, [sa.serverId]));
        expect(upd.rowCount).toBe(0);
        const del = await as(b.userId, q => q(`DELETE FROM ${table} WHERE server_id = $1`, [sa.serverId]));
        expect(del.rowCount).toBe(0);
        // ... while the member can
        expect((await as(a.userId, q => q(`UPDATE ${table} SET updated_at = NOW() WHERE server_id = $1`, [sa.serverId]))).rowCount).toBe(1);
    });

    test('a user of another server cannot insert into this server\'s settings', async () => {
        await refused(b.userId, `INSERT INTO ai_voice_settings (server_id) VALUES ($1)`, [sa.serverId]);
        await refused(b.userId, `INSERT INTO ai_providers (id, server_id, adapter, label) VALUES ($1, $2, 'ollama', 'x')`, [generateUlid(), sa.serverId]);
        await refused(b.userId, `INSERT INTO ai_capability_routes (server_id, capability, provider_id, model) VALUES ($1, 'stt', $2, 'm')`, [sa.serverId, providerA]);
    });

    test('a member can insert and upsert their own server\'s settings (ON CONFLICT ... RETURNING)', async () => {
        const res = await as(a.userId, q => q(
            `INSERT INTO ai_voice_settings (server_id) VALUES ($1) ON CONFLICT (server_id) DO UPDATE SET updated_at = NOW() RETURNING server_id`, [sa.serverId]));
        expect(res.rowCount).toBe(1);
    });

    test('ai_usage_events: members read it, nobody inserts as app_user (the owner connection records usage)', async () => {
        await refused(a.userId, `INSERT INTO ai_usage_events (id, server_id, channel_id, message_id, provider, model) VALUES ($1, $2, $3, $4, 'x', 'x')`,
            [generateUlid(), sa.serverId, sa.generalChannelId, generateUlid()]);
        await refused(b.userId, `INSERT INTO ai_usage_events (id, server_id, channel_id, message_id, provider, model) VALUES ($1, $2, $3, $4, 'x', 'x')`,
            [generateUlid(), sa.serverId, sa.generalChannelId, generateUlid()]);
    });

    test('ai_dispatch_log: app_user sees nothing and writes nothing', async () => {
        expect(await count(a.userId, 'ai_dispatch_log')).toBe(0);
        await refused(a.userId, `INSERT INTO ai_dispatch_log (message_id, bot_id) VALUES ($1, $2)`, [generateUlid(), botA]);
        expect(Number((await ctx.db.query('SELECT count(*)::int AS n FROM ai_dispatch_log')).rows[0].n)).toBe(2);
    });

    test('ai_decision_settings: a bot reads its own server\'s row (message attachments need the thresholds), no other', async () => {
        expect(await count(botA, 'ai_decision_settings', `server_id = '${sa.serverId}'`)).toBe(1);
        expect(await count(botA, 'ai_decision_settings', `server_id = '${sb.serverId}'`)).toBe(0);
        expect(await count(botB, 'ai_decision_settings', `server_id = '${sb.serverId}'`)).toBe(1);
        // ... but it does not change them
        expect((await as(botA, q => q(`UPDATE ai_decision_settings SET updated_at = NOW() WHERE server_id = $1`, [sa.serverId]))).rowCount).toBe(0);
        expect((await as(botA, q => q(`DELETE FROM ai_decision_settings WHERE server_id = $1`, [sa.serverId]))).rowCount).toBe(0);
    });

    test('the other settings stay closed to bots', async () => {
        for (const t of ['ai_providers', 'ai_capability_routes', 'ai_provider_config', 'ai_usage_events']) expect(await count(botA, t)).toBe(0);
    });
});

describe('bot cursors: a bot sees and writes only its own', () => {
    const last = generateUlid();
    test('read cursors', async () => {
        expect(await count(botA, 'bot_read_cursors')).toBe(1);
        expect(await count(botA, 'bot_read_cursors', `bot_id = '${botB}'`)).toBe(0);
        expect(await count(botA2, 'bot_read_cursors')).toBe(0);      // same server, another bot
        expect(await count(a.userId, 'bot_read_cursors')).toBe(0);   // the bot's owner is not the bot
        expect((await as(botA2, q => q(`UPDATE bot_read_cursors SET last_read_id = $1 WHERE bot_id = $2`, [last, botA]))).rowCount).toBe(0);
        await refused(botA2, `INSERT INTO bot_read_cursors (bot_id, channel_id, last_read_id) VALUES ($1, $2, $3)`, [botA, sa.generalChannelId, last]);
        // The route's upsert for its own cursor works
        const up = await as(botA, q => q(
            `INSERT INTO bot_read_cursors (bot_id, channel_id, last_read_id, updated_at) VALUES ($1, $2, $3, NOW())
             ON CONFLICT (bot_id, channel_id) DO UPDATE SET last_read_id = $3, updated_at = NOW()`, [botA, sa.generalChannelId, last]));
        expect(up.rowCount).toBe(1);
    });

    test('thread cursors', async () => {
        const thread = (await ctx.request.post(`/channels/${sa.generalChannelId}/messages`).set(a.auth).send({ content: 'thread' })).body.id;
        await ctx.db.query(`INSERT INTO bot_thread_cursors (bot_id, thread_id, channel_id, last_read_id) VALUES ($1, $2, $3, $4)`, [botA, thread, sa.generalChannelId, last]);
        expect(await count(botA, 'bot_thread_cursors')).toBe(1);
        expect(await count(botA2, 'bot_thread_cursors')).toBe(0);
        expect(await count(botB, 'bot_thread_cursors')).toBe(0);
        expect(await count(a.userId, 'bot_thread_cursors')).toBe(0);
        await refused(botA2, `INSERT INTO bot_thread_cursors (bot_id, thread_id, channel_id, last_read_id) VALUES ($1, $2, $3, $4)`, [botA, thread, sa.generalChannelId, last]);
        const up = await as(botA, q => q(
            `INSERT INTO bot_thread_cursors (bot_id, thread_id, channel_id, last_read_id, updated_at) VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (bot_id, thread_id) DO UPDATE SET last_read_id = $4, updated_at = NOW()`, [botA, thread, sa.generalChannelId, last]));
        expect(up.rowCount).toBe(1);
    });
});

describe('channel permission overrides: the server\'s members and bots with access to the channel', () => {
    test('a member sees their server\'s overrides, including another member\'s', async () => {
        expect(await count(a.userId, 'channel_role_overrides')).toBe(1);
        expect(await count(a.userId, 'channel_role_overrides', `channel_id = '${sb.generalChannelId}'`)).toBe(0);
        expect(await count(b.userId, 'channel_role_overrides', `channel_id = '${sb.generalChannelId}'`)).toBe(1);
        expect(await count(a.userId, 'channel_member_overrides', `channel_id = '${sa.generalChannelId}' AND user_id = '${a.userId}'`)).toBe(1);
        expect(await count(a.userId, 'channel_member_overrides')).toBe(1);
        expect(await count(b.userId, 'channel_member_overrides', `channel_id = '${sa.generalChannelId}'`)).toBe(0);
    });

    test('a member who sees another member\'s permissions: the override of someone else in the same server is visible', async () => {
        const other = await authedUser(ctx.request, 'rlsbcarol');
        await ctx.db.query(`INSERT INTO server_members (server_id, user_id) VALUES ($1, $2)`, [sa.serverId, other.userId]);
        await ctx.db.query(`INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1, $2, 0, 2)`, [sa.generalChannelId, other.userId]);
        expect(await count(a.userId, 'channel_member_overrides', `user_id = '${other.userId}'`)).toBe(1);
        expect(await count(other.userId, 'channel_member_overrides')).toBe(2);
        expect(await count(b.userId, 'channel_member_overrides', `user_id = '${other.userId}'`)).toBe(0);
    });

    test('a bot with access to the channel reads them (permission checks for bots); one without does not', async () => {
        expect(await count(botA, 'channel_role_overrides')).toBe(1);
        expect(await count(botA, 'channel_member_overrides', `channel_id = '${sa.generalChannelId}'`)).toBeGreaterThan(0);
        expect(await count(botA2, 'channel_role_overrides')).toBe(0);
        expect(await count(botB, 'channel_role_overrides', `channel_id = '${sa.generalChannelId}'`)).toBe(0);
    });

    test('writes: a member of the server can set and remove overrides, a user of another server cannot', async () => {
        expect((await as(a.userId, q => q(
            `INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1, $2, 3, 0)
             ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = 3, deny = 0 RETURNING role_id`, [sa.generalChannelId, roleA]))).rowCount).toBe(1);
        expect((await as(a.userId, q => q(`DELETE FROM channel_role_overrides WHERE channel_id = $1 AND role_id = $2 RETURNING role_id`, [sa.generalChannelId, roleA]))).rowCount).toBe(1);
        expect((await as(a.userId, q => q(
            `INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1, $2, 3, 0)
             ON CONFLICT (channel_id, user_id) DO UPDATE SET allow = 3, deny = 0 RETURNING user_id`, [sa.generalChannelId, a.userId]))).rowCount).toBe(1);

        await refused(b.userId, `INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1, $2, 3, 0)`, [sa.generalChannelId, roleB]);
        await refused(b.userId, `INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1, $2, 3, 0)`, [sa.generalChannelId, b.userId]);
        expect((await as(b.userId, q => q(`UPDATE channel_role_overrides SET allow = 7 WHERE channel_id = $1`, [sa.generalChannelId]))).rowCount).toBe(0);
        expect((await as(b.userId, q => q(`DELETE FROM channel_member_overrides WHERE channel_id = $1`, [sa.generalChannelId]))).rowCount).toBe(0);
    });

    test('deleting a role through the API still removes its overrides (the cascade runs as the owner)', async () => {
        const role = await ctx.request.post(`/servers/${sa.serverId}/roles`).set(a.auth).send({ name: 'rlsb-role', permissions: '0' });
        expect(role.status, JSON.stringify(role.body)).toBe(201);
        await ctx.db.query(`INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1, $2, 1, 0)`, [sa.generalChannelId, role.body.id]);
        const del = await ctx.request.delete(`/servers/${sa.serverId}/roles/${role.body.id}`).set(a.auth);
        expect(del.status, JSON.stringify(del.body)).toBeLessThan(300);
        expect(Number((await ctx.db.query('SELECT count(*)::int AS n FROM channel_role_overrides WHERE role_id = $1', [role.body.id])).rows[0].n)).toBe(0);
    });
});

describe('the whole set is covered', () => {
    test('all twelve tables have row-level security on', async () => {
        const { rows } = await ctx.db.query(
            `SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relrowsecurity AND relname = ANY($1) ORDER BY 1`,
            [['ai_providers', 'ai_capability_routes', 'ai_provider_config', 'ai_decision_settings', 'ai_model_agent_settings', 'ai_voice_settings',
              'ai_usage_events', 'ai_dispatch_log', 'bot_read_cursors', 'bot_thread_cursors', 'channel_member_overrides', 'channel_role_overrides']]);
        expect(rows).toHaveLength(12);
    });
});
