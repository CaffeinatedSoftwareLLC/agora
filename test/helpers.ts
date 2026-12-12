import { Pool } from 'pg';
import { buildApp } from '../src/app';
import supertest from 'supertest';
import { resetInitializedCache } from '../src/instance/check-initialized';

// ─── App lifecycle ───
// Each test FILE calls this in beforeAll / afterAll.
// Returns app (Fastify), db (Pool), request (supertest).
export async function setupTestApp(opts?: Pick<Parameters<typeof buildApp>[0] & {}, 'loginLimits'>) {
    const ownerUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
        ?? 'postgres://accord:accord@localhost:5432/accord_test';
    // TEST_RUNTIME_DB_URL: the app's own pool logs in as the production runtime role
    // (agora_runtime, src/db/runtime-role.ts) while `db`, which tests use for set-up and
    // cleanDatabase, stays on the owner. Unset: one pool on the owner, as always.
    const runtimeUrl = process.env.TEST_RUNTIME_DB_URL || undefined;
    const { app, db: appDb } = await buildApp({
        logger: false,
        jwtSecret: 'test-secret-do-not-use-in-prod',
        dbUrl: runtimeUrl ?? ownerUrl,
        rateLimit: false,
        ...opts,
    });
    const db = runtimeUrl ? new Pool({ connectionString: ownerUrl }) : appDb;
    await app.ready();
    return {
        app,
        db,
        request: supertest(app.server),
        async close() {
            await app.close();
            await db.end();
            if (db !== appDb) await appDb.end();
        },
    };
}

// ─── Shortcut: register + return auth context ───
export async function authedUser(
    req: supertest.Agent,
    name: string
) {
    const res = await req.post('/auth/register').send({
        username: name,
        email: `${name}@test.com`,
        password: 'TestPass123!',
    });
    if (res.status !== 201) {
        throw new Error(`authedUser(${name}) failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return {
        userId: res.body.user.id as string,
        token: res.body.accessToken as string,
        auth: { Authorization: `Bearer ${res.body.accessToken}` },
    };
}

// ─── Shortcut: create server + find #general ───
export async function createServer(
    req: supertest.Agent,
    auth: object,
    name: string
) {
    const server = await req.post('/servers').set(auth).send({ name });
    if (server.status !== 201) {
        throw new Error(`createServer(${name}) failed: ${server.status}`);
    }

    const channels = await req.get(`/servers/${server.body.id}/channels`).set(auth);

    // Explicit lookup — never assume array order
    const general = channels.body.find((c: any) => c.name === 'general');
    if (!general) {
        throw new Error('Server created without #general channel');
    }

    return {
        serverId: server.body.id as string,
        generalChannelId: general.id as string,
        everyoneRoleId: server.body.everyoneRoleId as string,
    };
}

// ─── Shortcut: invite + join ───
export async function joinViaInvite(
    req: supertest.Agent,
    ownerAuth: object,
    joinerAuth: object,
    serverId: string
) {
    const invite = await req
        .post(`/servers/${serverId}/invites`)
        .set(ownerAuth)
        .send({});

    const join = await req
        .post(`/invites/${invite.body.code}`)
        .set(joinerAuth);

    return join.body;
}

// ─── Database cleanup for test isolation ───
// TRUNCATE needs an exclusive lock on every table; work left over from the previous test (a presence
// or session update still in flight) can lock the same tables in the other order. Postgres then
// aborts one side with a deadlock (40P01); retry the TRUNCATE instead of failing the next test.
async function truncateRetrying(db: any, sql: string) {
    for (let attempt = 1; ; attempt++) {
        try { await db.query(sql); return; }
        catch (err: any) {
            if (err?.code !== '40P01' || attempt >= 5) throw err;
            await new Promise(r => setTimeout(r, 50 * attempt));
        }
    }
}

export async function cleanDatabase(db: any) {
    await truncateRetrying(db, 'TRUNCATE users, user_passkeys, servers, roles, channels, server_invites, sessions, messages, message_reactions, message_mentions, channel_unreads, instance_config, audit_log, instance_settings, files, bot_tokens, bot_channel_access, bot_read_cursors, bot_thread_cursors, ai_provider_config, ai_capability_routes, ai_providers, ai_usage_events, ai_decision_settings, ai_voice_settings, file_tag_definitions, file_tags, file_tag_jobs, permission_relays, agent_tool_requests, agent_runs, agent_inbox, agent_batches, agent_session_threads, agent_sessions, agent_profiles, agent_hosts, exec_run_tokens, exec_runs, ai_dispatch_log, member_roles, channel_role_overrides, channel_member_overrides CASCADE');
    // Re-seed instance_config so existing tests see an initialized instance
    await db.query(
        `INSERT INTO instance_config (key, value) VALUES
            ('setup_complete', 'true'),
            ('registration_policy', 'open'),
            ('instance_name', 'Agora')`
    );
    // Re-seed default file-sharing settings
    await db.query(
        `INSERT INTO instance_settings (key, value) VALUES
            ('files.max_size_bytes',      '26214400'::jsonb),
            ('files.allowed_extensions',  '["jpg","jpeg","png","gif","webp","pdf","txt","md","zip","mp3","mp4","mov","csv","json"]'::jsonb),
            ('files.retention_days',      'null'::jsonb),
            ('files.storage_quota_bytes', 'null'::jsonb),
            ('files.exif_strip',          'true'::jsonb)
        ON CONFLICT DO NOTHING`
    );
    // Reset the in-memory cache so the app re-reads from DB
    resetInitializedCache();
}

// ─── Shortcut: run POST /instance/setup for tests that need it ───
export async function setupInstance(
    req: supertest.Agent,
    opts?: { setupToken?: string; username?: string; email?: string; password?: string; instanceName?: string }
) {
    const token = opts?.setupToken ?? process.env.AGORA_SETUP_TOKEN ?? 'test-setup-token';
    const res = await req.post('/instance/setup').send({
        setupToken: token,
        username: opts?.username ?? 'admin',
        email: opts?.email ?? 'admin@test.com',
        password: opts?.password ?? 'TestPass123!',
        instanceName: opts?.instanceName ?? 'Test Instance',
    });
    if (res.status !== 201) {
        throw new Error(`setupInstance failed: ${res.status} ${JSON.stringify(res.body)}`);
    }
    return {
        userId: res.body.user.id as string,
        token: res.body.accessToken as string,
        auth: { Authorization: `Bearer ${res.body.accessToken}` },
    };
}

/**
 * Make an agent host a box's host, or a machine again (docs/agent-boxes.md §10). A profile on a
 * machine host is host mode: owner-only to wake or start, whatever its auth. On a box host an
 * api_key profile keeps the ordinary rules (owner, directors, allowed bots, lurk on everyone), so
 * tests of that routing run their profiles on a box host. The host's token keeps working; with no
 * agent_boxes row nothing box-specific runs. Create profiles first: the routes refuse a box host.
 * The agent_profiles trigger (migration 081) sets host_mode from the host's kind.
 */
export async function setHostKind(db: any, hostId: string, kind: 'box' | 'machine') {
    await db.query(`UPDATE agent_hosts SET kind = $2 WHERE id = $1`, [hostId, kind]);
    await db.query(`UPDATE agent_profiles SET host_mode = $2 WHERE host_id = $1`, [hostId, kind === 'machine']);
}
