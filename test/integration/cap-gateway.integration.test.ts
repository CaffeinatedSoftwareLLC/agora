import { vi } from 'vitest';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import Redis from 'ioredis';
import { setupTestApp, authedUser, createServer, cleanDatabase } from '../helpers';
import { generateUlid } from '../../src/utils/ulid';
import { buildCapGateway } from '../../src/gateway/cap-gateway';
import { hashToken } from '../../src/runtime/runner';
import { resolveLimits } from '../../src/runtime/limits';
import { isForwardable, EVENT_CHANNEL } from '../../src/lib/event-bridge';

/** WBS 3.4: capability gateway — auth, declared capabilities, caps, budgets, chat, messages, files. */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let gw: Awaited<ReturnType<typeof buildCapGateway>>;
let redis: Redis;
let owner: Awaited<ReturnType<typeof authedUser>>;
let serverId: string;
let channelId: string;
let botId: string;
let threadId: string;
const published: any[] = [];
let sub: Redis;

async function waitFor(check: () => Promise<boolean>) {
    for (let i = 0; i < 40; i++) {
        if (await check()) return;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error('waitFor timed out');
}

/** Create a running run with a live token; returns the bearer token. */
async function makeRun(opts: { capabilities?: string[]; limits?: Record<string, number>; status?: string; expired?: boolean; revoked?: boolean; thread?: string | null } = {}) {
    const runId = generateUlid();
    await ctx.db.query(
        `INSERT INTO exec_runs (id, server_id, channel_id, thread_id, submitted_by, code, code_sha256, limits, gate_decision, status, requested_capabilities)
         VALUES ($1, $2, $3, $4, $5, 'x', $6, $7, 'auto_run', $8, $9)`,
        [runId, serverId, channelId, opts.thread === undefined ? threadId : opts.thread, botId, 'a'.repeat(64),
         JSON.stringify({ ...resolveLimits('standard'), ...opts.limits }), opts.status ?? 'running', opts.capabilities ?? ['chat']]
    );
    const token = `art_${randomBytes(32).toString('base64url')}`;
    await ctx.db.query(
        `INSERT INTO exec_run_tokens (token_hash, run_id, server_id, capabilities, expires_at, revoked_at)
         VALUES ($1, $2, $3, $4, NOW() + ($5 || ' seconds')::interval, $6)`,
        [hashToken(token), runId, serverId, opts.capabilities ?? ['chat'], opts.expired ? '-5' : '300', opts.revoked ? new Date() : null]
    );
    return { runId, token, auth: { authorization: `Bearer ${token}` } };
}

async function pausedReason(): Promise<string | null> {
    const row = (await ctx.db.query('SELECT bot_paused_at, bot_paused_reason FROM users WHERE id = $1', [botId])).rows[0];
    return row.bot_paused_at ? row.bot_paused_reason : null;
}

async function resumeBot() {
    await ctx.db.query('UPDATE users SET bot_paused_at = NULL, bot_paused_reason = NULL WHERE id = $1', [botId]);
}

function sse(events: unknown[]) {
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''), { status: 200 });
}

beforeAll(async () => {
    ctx = await setupTestApp();
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'gwowner');
    ({ serverId, generalChannelId: channelId } = await createServer(ctx.request, owner.auth, 'Gateway Server'));

    const bot = await ctx.request.post(`/servers/${serverId}/bots`).set(owner.auth).send({ username: 'runbot' });
    botId = bot.body.id;
    await waitFor(async () => (await ctx.db.query('SELECT 1 FROM users WHERE id = $1', [botId])).rows.length > 0);
    await ctx.db.query("UPDATE users SET runtime_access = 'auto' WHERE id = $1", [botId]);
    await ctx.request.post(`/channels/${channelId}/bots/${botId}`).set(owner.auth);
    await waitFor(async () => (await ctx.db.query('SELECT 1 FROM bot_channel_access WHERE bot_id = $1', [botId])).rows.length > 0);

    const parent = await ctx.request.post(`/channels/${channelId}/messages`).set(owner.auth).send({ content: 'run thread' });
    threadId = parent.body.id;
    await waitFor(async () => (await ctx.db.query('SELECT 1 FROM messages WHERE id = $1', [threadId])).rows.length > 0);

    // Chat route: Gemini with a key (provider calls are mocked)
    const prov = await ctx.request.post(`/servers/${serverId}/ai/providers`).set(owner.auth).send({ adapter: 'gemini', apiKey: 'gw-gem-key' });
    await waitFor(async () => (await ctx.db.query('SELECT 1 FROM ai_providers WHERE id = $1', [prov.body.id])).rows.length > 0);
    await ctx.request.put(`/servers/${serverId}/ai/routes/chat`).set(owner.auth).send({ providerId: prov.body.id, model: 'gemini-3.8-flash' });
    await waitFor(async () => (await ctx.db.query('SELECT 1 FROM ai_capability_routes WHERE server_id = $1', [serverId])).rows.length > 0);

    const redisUrl = process.env.REDIS_URL ?? 'redis://localhost:6379';
    redis = new Redis(redisUrl, { maxRetriesPerRequest: null });
    sub = new Redis(redisUrl, { maxRetriesPerRequest: null });
    await sub.subscribe(EVENT_CHANNEL);
    sub.on('message', (_c, raw) => published.push(JSON.parse(raw)));

    gw = await buildCapGateway({ db: ctx.db, redis });
});

afterAll(async () => {
    vi.unstubAllGlobals();
    await gw.close();
    redis.disconnect();
    sub.disconnect();
    await ctx.close();
});

describe('authentication', () => {
    test('rejects missing, malformed, and unknown tokens', async () => {
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/chat' })).statusCode).toBe(401);
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: { authorization: `Bearer art_${'x'.repeat(43)}` } })).statusCode).toBe(401);
        // Unknown tokens belong to no run, so no bot is tripped
        expect(await pausedReason()).toBeNull();
    });

    test('rejects revoked, expired, and finished-run tokens and trips the leaking run bot', async () => {
        for (const opts of [{ revoked: true }, { expired: true }, { status: 'succeeded' }]) {
            const { runId, auth } = await makeRun(opts);
            const res = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {} });
            expect(res.statusCode, JSON.stringify(opts)).toBe(401);
            expect(await pausedReason(), JSON.stringify(opts)).toBe(`Tripwire: a run token was used outside its run (run ${runId})`);
            await resumeBot();
        }
    });

    test('a token is bound to the first address that uses it', async () => {
        const { auth } = await makeRun();
        const boundIp = async () => (await ctx.db.query('SELECT bound_ip FROM exec_run_tokens WHERE token_hash = $1', [hashToken(auth.authorization.slice(7))])).rows[0].bound_ip;
        expect(await boundIp()).toBeNull();

        // First use binds (the request itself is rejected later, as invalid input: auth passed)
        const first = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {}, remoteAddress: '172.30.0.5' });
        expect(first.statusCode).toBe(400);
        expect(await boundIp()).toBe('172.30.0.5');

        // The same sandbox keeps working
        const again = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {}, remoteAddress: '172.30.0.5' });
        expect(again.statusCode).toBe(400);
        expect(await pausedReason()).toBeNull();
    });

    test('a live token replayed from another address is refused and trips the bot', async () => {
        const { runId, auth } = await makeRun();
        await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {}, remoteAddress: '172.30.0.5' });

        const replay = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {}, remoteAddress: '172.30.0.9' });
        expect(replay.statusCode).toBe(401);
        expect(replay.json().message ?? replay.body).toContain('different address');
        expect(await pausedReason()).toBe(`Tripwire: a run token was used outside its run (run ${runId})`);
        await resumeBot();
    });

    test('a paused submitting bot is 423', async () => {
        const { auth } = await makeRun();
        await ctx.db.query('UPDATE users SET bot_paused_at = NOW() WHERE id = $1', [botId]);
        try {
            const res = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {} });
            expect(res.statusCode).toBe(423);
        } finally {
            await ctx.db.query('UPDATE users SET bot_paused_at = NULL WHERE id = $1', [botId]);
        }
    });

    test.each([
        ['the submitting bot is suspended', 'bot', 'account_suspended'],
        ['the submitting bot\'s owner is suspended', 'owner', 'bot_owner_inactive'],
    ])('a run token is 403 when %s', async (_label, who, code) => {
        const { auth } = await makeRun();
        const target = who === 'bot' ? botId : owner.userId;
        await ctx.db.query("UPDATE users SET account_status = 'suspended' WHERE id = $1", [target]);
        try {
            const res = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {} });
            expect(res.statusCode).toBe(403);
            expect(res.json().code).toBe(code);
            expect(await pausedReason()).toBeNull();
        } finally {
            await ctx.db.query("UPDATE users SET account_status = 'active' WHERE id = $1", [target]);
        }
    });

    test('a run token of a bot without an owner is 403 (fails closed)', async () => {
        const { auth } = await makeRun();
        const ownerId = (await ctx.db.query('SELECT bot_owner_id FROM users WHERE id = $1', [botId])).rows[0].bot_owner_id;
        await ctx.db.query('UPDATE users SET bot_owner_id = NULL WHERE id = $1', [botId]);
        try {
            const res = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: {} });
            expect(res.statusCode).toBe(403);
            expect(res.json().code).toBe('bot_owner_inactive');
        } finally {
            await ctx.db.query('UPDATE users SET bot_owner_id = $2 WHERE id = $1', [botId, ownerId]);
        }
    });

    test('health needs no token', async () => {
        expect((await gw.inject({ method: 'GET', url: '/health' })).json()).toEqual({ status: 'ok' });
    });
});

describe('capabilities', () => {
    test('unknown capability 404, undeclared 403, unimplemented 501', async () => {
        const { auth } = await makeRun({ capabilities: ['chat', 'decide'] });
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/teleport', headers: auth, payload: {} })).statusCode).toBe(404);
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/image', headers: auth, payload: {} })).json().code).toBe('not_declared');
        expect((await gw.inject({ method: 'POST', url: '/v1/capabilities/decide', headers: auth, payload: {} })).statusCode).toBe(501);
    });

    test('chat calls the routed provider with the server key and records usage against the run', async () => {
        const fetchMock = vi.fn(async () => sse([
            { candidates: [{ content: { parts: [{ text: 'Hi from ' }] } }] },
            { candidates: [{ content: { parts: [{ text: 'Gemini' }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 } },
        ]));
        vi.stubGlobal('fetch', fetchMock);
        try {
            const { runId, auth } = await makeRun();
            const res = await gw.inject({
                method: 'POST', url: '/v1/capabilities/chat', headers: auth,
                payload: { messages: [{ role: 'user', content: 'hello' }], system: 'be brief' },
            });
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual({ text: 'Hi from Gemini', usage: { inputTokens: 5, outputTokens: 3 } });

            const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
            expect(url).toContain('/models/gemini-3.8-flash:streamGenerateContent');
            expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('gw-gem-key');

            const usage = await ctx.db.query('SELECT capability, run_id, input_tokens, output_tokens FROM ai_usage_events WHERE run_id = $1', [runId]);
            expect(usage.rows).toEqual([{ capability: 'chat', run_id: runId, input_tokens: 5, output_tokens: 3 }]);
            expect((await ctx.db.query('SELECT capability_calls FROM exec_runs WHERE id = $1', [runId])).rows[0].capability_calls).toBe(1);
        } finally {
            vi.unstubAllGlobals();
        }
    });

    test('invalid chat input is 400 and does not consume a call', async () => {
        const { runId, auth } = await makeRun();
        const res = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: { messages: [{ role: 'system', content: 'x' }] } });
        expect(res.statusCode).toBe(400);
        expect(res.json().code).toBe('invalid_input');
        expect((await ctx.db.query('SELECT capability_calls FROM exec_runs WHERE id = $1', [runId])).rows[0].capability_calls).toBe(0);
    });

    test('per-run call cap', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => sse([])));
        try {
            const { runId, auth } = await makeRun({ limits: { capabilityCalls: 2 } });
            const call = () => gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: { messages: [{ role: 'user', content: 'x' }] } });
            expect((await call()).statusCode).toBe(200);
            expect((await call()).statusCode).toBe(200);
            published.length = 0;
            const third = await call();
            expect(third.statusCode).toBe(429);
            expect(third.json().code).toBe('call_limit');

            // Tripwire: the bot is paused, the thread gets a notice, and further calls are 423
            expect(await pausedReason()).toMatch(/^Tripwire: a run hit its capability-call limit/);
            const notice = await ctx.db.query(
                "SELECT thread_id, author_id, system_data FROM messages WHERE system_event = 'runtime_tripwire' AND system_data->>'runId' = $1",
                [runId]
            );
            expect(notice.rows).toHaveLength(1);
            expect(notice.rows[0].thread_id.trim()).toBe(threadId);
            expect(notice.rows[0].author_id).toBeNull();
            expect(notice.rows[0].system_data).toMatchObject({ kind: 'runtime_tripwire', trigger: 'call_cap', status: 'paused', botId });
            await waitFor(async () => published.some(e => e.event === 'Message' && e.data.systemEvent === 'runtime_tripwire'));
            expect((await call()).statusCode).toBe(423);

            const audit = await ctx.db.query("SELECT actor_id FROM audit_log WHERE action = 'bot_pause_tripwire' AND target_id = $1", [botId]);
            expect(audit.rows.length).toBeGreaterThan(0);
        } finally {
            vi.unstubAllGlobals();
            await resumeBot();
        }
    });

    test('a second trip on an already-paused bot posts no second notice', async () => {
        const { runId } = await makeRun();
        const { tripBot } = await import('../../src/runtime/tripwires');
        expect((await tripBot(ctx.db, runId, 'call_cap')).paused).toBe(true);
        const again = await tripBot(ctx.db, runId, 'token_misuse');
        expect(again).toEqual({ paused: false, events: [] });
        expect(await pausedReason()).toMatch(/capability-call limit/);
        const notices = await ctx.db.query("SELECT 1 FROM messages WHERE system_event = 'runtime_tripwire' AND system_data->>'runId' = $1", [runId]);
        expect(notices.rows).toHaveLength(1);
        await resumeBot();
    });

    test('route budget and disabled routes', async () => {
        const { auth } = await makeRun();
        await ctx.db.query("UPDATE ai_capability_routes SET daily_request_limit = 1 WHERE server_id = $1", [serverId]);
        await ctx.db.query(
            `INSERT INTO ai_usage_events (id, server_id, provider, model, latency_ms, capability) VALUES ($1, $2, 'gemini', 'm', 1, 'chat')`,
            [generateUlid(), serverId]
        );
        const over = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: { messages: [{ role: 'user', content: 'x' }] } });
        expect(over.json().code).toBe('budget_exceeded');

        await ctx.db.query("UPDATE ai_capability_routes SET daily_request_limit = NULL, enabled = false WHERE server_id = $1", [serverId]);
        const off = await gw.inject({ method: 'POST', url: '/v1/capabilities/chat', headers: auth, payload: { messages: [{ role: 'user', content: 'x' }] } });
        expect(off.statusCode).toBe(503);
        expect(off.json().code).toBe('capability_unavailable');
        await ctx.db.query("UPDATE ai_capability_routes SET enabled = true WHERE server_id = $1", [serverId]);
    });
});

describe('search, image, and tts (Phase 4)', () => {
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    const cap = (name: string, auth: Record<string, string>, payload: unknown) =>
        gw.inject({ method: 'POST', url: `/v1/capabilities/${name}`, headers: auth, payload: payload as any });

    beforeAll(async () => {
        const gem = (await ctx.db.query("SELECT id FROM ai_providers WHERE server_id = $1 AND adapter = 'gemini'", [serverId])).rows[0].id.trim();
        for (const [capability, model] of [['search', 'gemini-3.8-flash'], ['image', 'gemini-3.1-flash-image'], ['tts', 'gemini-3.8-flash-tts']]) {
            const res = await ctx.request.put(`/servers/${serverId}/ai/routes/${capability}`).set(owner.auth).send({ providerId: gem, model, enabled: true });
            expect(res.status).toBe(200);
        }
        await waitFor(async () => (await ctx.db.query('SELECT 1 FROM ai_capability_routes WHERE server_id = $1 AND capability = $2', [serverId, 'tts'])).rows.length > 0);
    });

    afterEach(() => { vi.unstubAllGlobals(); });

    test('gemini search: the grounded answer is posted verbatim with Search Suggestions, and returned to the run', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => json({
            candidates: [{
                content: { parts: [{ text: 'Deno 2.9 shipped in September.' }] },
                groundingMetadata: {
                    webSearchQueries: ['deno latest release'],
                    searchEntryPoint: { renderedContent: '<style>.c{}</style><div class="c"><a href="https://www.google.com/search?q=deno">deno</a></div>' },
                    groundingChunks: [{ web: { uri: 'https://deno.com/blog', title: 'deno.com' } }],
                },
            }],
            usageMetadata: { promptTokenCount: 8, toolUsePromptTokenCount: 30, candidatesTokenCount: 9 },
        })));
        published.length = 0;
        const { runId, auth } = await makeRun({ capabilities: ['search'] });
        const res = await cap('search', auth, { query: 'latest deno release' });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body).toMatchObject({
            answer: 'Deno 2.9 shipped in September.',
            citations: [{ url: 'https://deno.com/blog', title: 'deno.com' }],
            usage: { inputTokens: 38, outputTokens: 9 },
        });

        const msg = (await ctx.db.query('SELECT id, content, thread_id, author_id, system_event, system_data FROM messages WHERE id = $1', [body.displayedIn])).rows[0];
        expect(msg.system_event).toBe('runtime_search');
        expect(msg.content).toBe('Deno 2.9 shipped in September.');
        expect(msg.thread_id.trim()).toBe(threadId);
        expect(msg.author_id).toBeNull();
        expect(msg.system_data).toMatchObject({
            kind: 'runtime_search', runId, query: 'latest deno release', queries: ['deno latest release'],
            citations: [{ url: 'https://deno.com/blog', title: 'deno.com' }],
        });
        expect(msg.system_data.suggestionsHtml).toContain('google.com/search');
        await waitFor(async () => published.some(e => e.event === 'Message' && e.data.systemEvent === 'runtime_search'));

        const usage = await ctx.db.query('SELECT capability, input_tokens, output_tokens, error FROM ai_usage_events WHERE run_id = $1', [runId]);
        expect(usage.rows).toEqual([{ capability: 'search', input_tokens: 38, output_tokens: 9, error: null }]);
    });

    test('image returns base64 bytes and MIME type', async () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        const fetchMock = vi.fn(async () => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] } }] }));
        vi.stubGlobal('fetch', fetchMock);
        const { auth } = await makeRun({ capabilities: ['image'] });
        const res = await cap('image', auth, { prompt: 'a monstera under grow lights', aspectRatio: '4:3', imageSize: '1K' });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ data: png.toString('base64'), mime: 'image/png' });
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toContain('/models/gemini-3.1-flash-image:generateContent');
        expect(JSON.parse(init.body as string).generationConfig.imageConfig).toEqual({ aspectRatio: '4:3', imageSize: '1K' });
    });

    test('tts returns WAV audio; speaker-labelled text becomes tagged dialogue parts', async () => {
        const fetchMock = vi.fn(async () => json({
            candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: Buffer.alloc(100).toString('base64') } }] } }],
        }));
        vi.stubGlobal('fetch', fetchMock);
        const { auth } = await makeRun({ capabilities: ['tts'] });
        const res = await cap('tts', auth, { text: 'Joe: hi\nthere\nJane: hello', speakers: [{ speaker: 'Joe', voice: 'Kore' }, { speaker: 'Jane', voice: 'Puck' }] });
        expect(res.statusCode).toBe(200);
        const audio = Buffer.from(res.json().data, 'base64');
        expect(res.json().mime).toBe('audio/wav');
        expect(audio.subarray(0, 4).toString('ascii')).toBe('RIFF');
        expect(audio.length).toBe(144);
        const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
        expect(body.contents[0].parts).toEqual([
            { text: 'hi there', speechMetadata: { speaker: 'Joe' } },
            { text: 'hello', speechMetadata: { speaker: 'Jane' } },
        ]);
    });

    test('invalid inputs are 400 and consume no call', async () => {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);
        const { runId, auth } = await makeRun({ capabilities: ['search', 'image', 'tts'] });
        const bad: [string, unknown][] = [
            ['search', { query: '' }],
            ['search', { query: 'x', maxResults: 50 }],
            ['search', { query: 'x', region: 'us' }],
            ['image', { prompt: 'x', aspectRatio: 'wide' }],
            ['image', { prompt: 'x', imageSize: '8K' }],
            ['tts', { text: 'x', voice: 'Kore', speakers: [{ speaker: 'A', voice: 'Puck' }] }],
            ['tts', { text: 'x', speakers: [{ speaker: 'A', voice: 'P' }, { speaker: 'B', voice: 'Q' }, { speaker: 'C', voice: 'R' }] }],
            ['tts', { text: 'x', voice: '<script>' }],
            ['tts', { text: 'Joe: hi\nBob: hey', speakers: [{ speaker: 'Joe', voice: 'Kore' }, { speaker: 'Jane', voice: 'Puck' }] }],
            ['tts', { text: 'no labels here', speakers: [{ speaker: 'Joe', voice: 'Kore' }, { speaker: 'Jane', voice: 'Puck' }] }],
        ];
        for (const [name, payload] of bad) {
            const res = await cap(name, auth, payload);
            expect(res.statusCode, JSON.stringify(payload)).toBe(400);
            expect(res.json().code).toBe('invalid_input');
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect((await ctx.db.query('SELECT capability_calls FROM exec_runs WHERE id = $1', [runId])).rows[0].capability_calls).toBe(0);
    });

    test('provider failure is 502 and recorded against the run', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => json({ error: { message: 'quota exceeded' } }, 429)));
        const { runId, auth } = await makeRun({ capabilities: ['image'] });
        const res = await cap('image', auth, { prompt: 'x' });
        expect(res.statusCode).toBe(502);
        expect(res.json()).toEqual({ error: 'Gemini API 429: quota exceeded', code: 'provider_error' });
        const usage = await ctx.db.query('SELECT error FROM ai_usage_events WHERE run_id = $1', [runId]);
        expect(usage.rows).toEqual([{ error: 'Gemini API 429: quota exceeded' }]);
    });

    test('tavily search returns results to the run without posting', async () => {
        const prov = await ctx.request.post(`/servers/${serverId}/ai/providers`).set(owner.auth).send({ adapter: 'tavily', apiKey: 'tvly-test' });
        expect(prov.status).toBe(201);
        await waitFor(async () => (await ctx.db.query('SELECT 1 FROM ai_providers WHERE id = $1', [prov.body.id])).rows.length > 0);
        const route = await ctx.request.put(`/servers/${serverId}/ai/routes/search`).set(owner.auth).send({ providerId: prov.body.id, model: 'basic', enabled: true });
        expect(route.status).toBe(200);
        await waitFor(async () => (await ctx.db.query('SELECT 1 FROM ai_capability_routes WHERE server_id = $1 AND provider_id = $2', [serverId, prov.body.id])).rows.length > 0);

        const fetchMock = vi.fn(async () => json({ answer: 'Use a well-draining mix.', results: [{ title: 'NC State Extension', url: 'https://plants.ces.ncsu.edu/x', content: 'Soil…' }] }));
        vi.stubGlobal('fetch', fetchMock);
        const { runId, auth } = await makeRun({ capabilities: ['search'] });
        const res = await cap('search', auth, { query: 'monstera soil', maxResults: 3 });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toEqual({
            answer: 'Use a well-draining mix.',
            citations: [{ url: 'https://plants.ces.ncsu.edu/x', title: 'NC State Extension', snippet: 'Soil…' }],
            usage: { inputTokens: 0, outputTokens: 0 },
            // No decision model on this server: results are untouched and say so
            screening: { status: 'off' },
        });
        const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
        expect(url).toBe('https://api.tavily.com/search');
        expect((init.headers as Record<string, string>).Authorization).toBe('Bearer tvly-test');
        const posted = await ctx.db.query("SELECT 1 FROM messages WHERE system_event = 'runtime_search' AND system_data->>'runId' = $1", [runId]);
        expect(posted.rows).toHaveLength(0);
    });
});

describe('results cards (4.1)', () => {
    const card = {
        title: 'CI #42',
        summary: '4 of 5 passed; test_create returned 500.',
        summarySource: 'model',
        totals: { passed: 4, failed: 1, skipped: 0, durationMs: 1234 },
        suites: [{ name: 'tests.test_api', passed: 3, failed: 1, skipped: 0, durationMs: 1000 }, { name: 'tests.test_util', passed: 1, failed: 0, skipped: 0 }],
        failures: [{ name: 'test_create', suite: 'tests.test_api', message: 'assert 500 == 201' }],
    };
    const post = (auth: Record<string, string>, payload: unknown) =>
        gw.inject({ method: 'POST', url: '/v1/reports', headers: auth, payload: payload as any });

    test('posts a bot-authored card with the attachment into the run\'s thread', async () => {
        published.length = 0;
        const { runId, auth } = await makeRun();
        const res = await post(auth, { ...card, attachment: { name: 'ci-42.md', content: '# CI #42\n\nfull report' } });
        expect(res.statusCode).toBe(201);
        const { id, fileId } = res.json();
        expect(fileId).toBeTruthy();

        const msg = (await ctx.db.query('SELECT author_id, thread_id, content, system_event, system_data FROM messages WHERE id = $1', [id])).rows[0];
        expect(msg.author_id.trim()).toBe(botId);
        expect(msg.thread_id.trim()).toBe(threadId);
        expect(msg.system_event).toBe('runtime_report');
        expect(msg.system_data).toEqual({
            kind: 'runtime_report', runId, title: 'CI #42', summary: card.summary, summarySource: 'model',
            totals: card.totals, suites: card.suites, failures: card.failures,
        });
        expect(msg.content).toBe('❌ CI #42: 4 passed, 1 failed, 0 skipped\n\n4 of 5 passed; test_create returned 500.');

        const file = (await ctx.db.query('SELECT message_id, filename FROM files WHERE id = $1', [fileId])).rows[0];
        expect(file.message_id.trim()).toBe(id);
        expect(file.filename).toBe('ci-42.md');
        const run = (await ctx.db.query('SELECT capability_calls, artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0];
        expect(run).toEqual({ capability_calls: 1, artifact_count: 1 });

        await waitFor(async () => published.some(e => e.event === 'Message' && e.data.id === id));
        const event = published.find(e => e.event === 'Message' && e.data.id === id);
        expect(event.data).toMatchObject({ systemEvent: 'runtime_report', authorId: botId, threadId });
        expect(event.data.systemData.totals).toEqual(card.totals);
        expect(event.data.attachments).toHaveLength(1);
    });

    test('a card without an attachment and a passing run', async () => {
        const { auth } = await makeRun();
        const res = await post(auth, { title: 'Nightly', totals: { passed: 10, failed: 0, skipped: 2 } });
        expect(res.statusCode).toBe(201);
        expect(res.json().fileId).toBeUndefined();
        const msg = (await ctx.db.query('SELECT content, system_data FROM messages WHERE id = $1', [res.json().id])).rows[0];
        expect(msg.content).toBe('✅ Nightly: 10 passed, 0 failed, 2 skipped');
        expect(msg.system_data).toMatchObject({ suites: [], failures: [], summary: null });
    });

    test('the message API returns the card data to clients', async () => {
        const { auth } = await makeRun();
        const { id } = (await post(auth, { title: 'API check', totals: { passed: 1, failed: 0, skipped: 0 } })).json();
        const res = await ctx.request.get(`/channels/${channelId}/messages/${threadId}/replies`).set(owner.auth);
        const found = (res.body.messages ?? res.body).find((m: any) => m.id === id);
        expect(found).toMatchObject({ systemEvent: 'runtime_report', systemData: { title: 'API check' } });
    });

    test('invalid cards are 400 and consume no call', async () => {
        const { runId, auth } = await makeRun();
        const bad = [
            { totals: card.totals },
            { title: 'x', totals: { passed: 1, failed: 0 } },
            { title: 'x', totals: { passed: -1, failed: 0, skipped: 0 } },
            { title: 'x', totals: card.totals, failures: Array.from({ length: 21 }, (_, i) => ({ name: `t${i}`, message: 'm' })) },
            { title: 'x', totals: card.totals, summarySource: 'human' },
        ];
        for (const payload of bad) expect((await post(auth, payload)).statusCode, JSON.stringify(payload).slice(0, 80)).toBe(400);
        expect((await ctx.db.query('SELECT capability_calls FROM exec_runs WHERE id = $1', [runId])).rows[0].capability_calls).toBe(0);
    });

    test('unknown fields are stripped, never stored', async () => {
        const { auth } = await makeRun();
        const res = await post(auth, { title: 'x', totals: card.totals, html: '<script>', suites: [{ name: 'a', passed: 1, failed: 0, skipped: 0, color: 'red' }] });
        expect(res.statusCode).toBe(201);
        const data = (await ctx.db.query('SELECT system_data FROM messages WHERE id = $1', [res.json().id])).rows[0].system_data;
        expect(data.html).toBeUndefined();
        expect(data.suites).toEqual([{ name: 'a', passed: 1, failed: 0, skipped: 0 }]);
    });

    test('a rejected attachment returns file_rejected, releases the slot, and posts nothing', async () => {
        const { runId, auth } = await makeRun();
        const res = await post(auth, { ...card, attachment: { name: 'report.html', content: '<h1>hi</h1>' } });
        expect(res.statusCode).toBe(415);
        expect(res.json().code).toBe('file_rejected');
        expect((await ctx.db.query('SELECT artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0].artifact_count).toBe(0);
        const posted = await ctx.db.query("SELECT 1 FROM messages WHERE system_event = 'runtime_report' AND system_data->>'runId' = $1", [runId]);
        expect(posted.rows).toHaveLength(0);
    });

    test('attachments count against the artifact limit', async () => {
        const { auth } = await makeRun({ limits: { artifacts: 1 } });
        expect((await post(auth, { ...card, attachment: { name: 'a.md', content: 'a' } })).statusCode).toBe(201);
        const second = await post(auth, { ...card, attachment: { name: 'b.md', content: 'b' } });
        expect(second.statusCode).toBe(429);
        expect(second.json().code).toBe('artifact_limit');
    });
});

describe('video (5.3)', () => {
    const OP = 'models/veo-3.1-fast-generate-preview/operations/op1';
    const URI = 'https://generativelanguage.googleapis.com/v1beta/files/v1:download?alt=media';
    // Minimal ISO BMFF header: file-type recognizes it as video/mp4
    const MP4 = Buffer.concat([
        Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.from([0, 0, 2, 0]), Buffer.from('isomiso2'),
        Buffer.from([0, 0, 0, 0x10]), Buffer.from('mdat'), Buffer.alloc(8, 1),
    ]);
    let vidGw: Awaited<ReturnType<typeof buildCapGateway>>;
    const post = (auth: Record<string, string>, payload: unknown) =>
        vidGw.inject({ method: 'POST', url: '/v1/capabilities/video', headers: auth, payload: payload as any });

    function veo(opts: { fail?: boolean } = {}) {
        const fetchMock = vi.fn(async (url: string | URL) => {
            const u = String(url);
            if (u.endsWith(':predictLongRunning')) {
                return opts.fail
                    ? new Response(JSON.stringify({ error: { message: 'Quota exceeded for veo' } }), { status: 429 })
                    : new Response(JSON.stringify({ name: OP }));
            }
            if (u.endsWith(`/${OP}`)) return new Response(JSON.stringify({ name: OP, done: true, response: { generateVideoResponse: { generatedSamples: [{ video: { uri: URI } }] } } }));
            if (u === URI) return new Response(null, { status: 302, headers: { location: 'https://storage.googleapis.com/v/1.mp4' } });
            if (u.startsWith('https://storage.googleapis.com/')) return new Response(MP4);
            throw new Error(`unexpected ${u}`);
        });
        vi.stubGlobal('fetch', fetchMock);
        return fetchMock;
    }

    beforeAll(async () => {
        vidGw = await buildCapGateway({ db: ctx.db, redis, videoPollMs: 1 });
        const gem = (await ctx.db.query("SELECT id FROM ai_providers WHERE server_id = $1 AND adapter = 'gemini'", [serverId])).rows[0].id.trim();
        const res = await ctx.request.put(`/servers/${serverId}/ai/routes/video`).set(owner.auth).send({ providerId: gem, model: 'veo-3.1-fast-generate-preview', enabled: true });
        expect(res.status).toBe(200);
        await waitFor(async () => (await ctx.db.query("SELECT 1 FROM ai_capability_routes WHERE server_id = $1 AND capability = 'video'", [serverId])).rows.length > 0);
    });
    afterAll(async () => { await vidGw.close(); });
    afterEach(() => { vi.unstubAllGlobals(); });

    test('generates, stores, and posts the MP4 into the run\'s thread as the bot', async () => {
        const fetchMock = veo();
        published.length = 0;
        const { runId, auth } = await makeRun({ capabilities: ['video'] });
        const res = await post(auth, { prompt: 'a monstera leaf unfurling, timelapse', aspectRatio: '9:16', durationSeconds: 6, message: 'Here is your clip', filename: 'monstera.mp4' });
        expect(res.statusCode).toBe(201);
        const body = res.json();
        expect(body).toMatchObject({ mime: 'video/mp4', size: MP4.length });

        const msg = (await ctx.db.query('SELECT author_id, thread_id, content FROM messages WHERE id = $1', [body.messageId])).rows[0];
        expect(msg.author_id.trim()).toBe(botId);
        expect(msg.thread_id.trim()).toBe(threadId);
        expect(msg.content).toBe('Here is your clip');
        const file = (await ctx.db.query('SELECT message_id, filename, mime_type FROM files WHERE id = $1', [body.fileId])).rows[0];
        expect(file).toMatchObject({ filename: 'monstera.mp4', mime_type: 'video/mp4' });
        expect(file.message_id.trim()).toBe(body.messageId);

        const run = (await ctx.db.query('SELECT capability_calls, artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0];
        expect(run).toEqual({ capability_calls: 1, artifact_count: 1 });
        const usage = await ctx.db.query('SELECT capability, model, error FROM ai_usage_events WHERE run_id = $1', [runId]);
        expect(usage.rows).toEqual([{ capability: 'video', model: 'veo-3.1-fast-generate-preview', error: null }]);
        const submit = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
        expect(submit).toEqual({ instances: [{ prompt: 'a monstera leaf unfurling, timelapse' }], parameters: { aspectRatio: '9:16', durationSeconds: 6 } });
        await waitFor(async () => published.some(e => e.event === 'Message' && e.data.id === body.messageId));
    });

    test('invalid input is 400 before any provider call or artifact slot', async () => {
        const fetchMock = veo();
        const { runId, auth } = await makeRun({ capabilities: ['video'] });
        for (const payload of [
            { prompt: '' },
            { prompt: 'x', durationSeconds: 5 },
            { prompt: 'x', resolution: '1080p', durationSeconds: 4 },
            { prompt: 'x', aspectRatio: '1:1' },
            { prompt: 'x', filename: 'clip.mov' },
            { prompt: 'x', filename: '../clip.mp4' },
        ]) {
            const res = await post(auth, payload);
            expect(res.statusCode, JSON.stringify(payload)).toBe(400);
        }
        expect(fetchMock).not.toHaveBeenCalled();
        expect((await ctx.db.query('SELECT capability_calls, artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0]).toEqual({ capability_calls: 0, artifact_count: 0 });
    });

    test('a provider failure is 502, recorded, and releases the artifact slot', async () => {
        veo({ fail: true });
        const { runId, auth } = await makeRun({ capabilities: ['video'] });
        const res = await post(auth, { prompt: 'x' });
        expect(res.statusCode).toBe(502);
        expect(res.json()).toEqual({ error: 'Veo API 429: Quota exceeded for veo', code: 'provider_error' });
        expect((await ctx.db.query('SELECT artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0].artifact_count).toBe(0);
        const usage = await ctx.db.query('SELECT error FROM ai_usage_events WHERE run_id = $1', [runId]);
        expect(usage.rows).toEqual([{ error: 'Veo API 429: Quota exceeded for veo' }]);
    });

    test('with no artifact slot left, Veo is never called', async () => {
        const fetchMock = veo();
        const { runId, auth } = await makeRun({ capabilities: ['video'], limits: { artifacts: 1 } });
        await ctx.db.query('UPDATE exec_runs SET artifact_count = 1 WHERE id = $1', [runId]);
        const res = await post(auth, { prompt: 'x' });
        expect(res.statusCode).toBe(429);
        expect(res.json().code).toBe('artifact_limit');
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe('messages and files', () => {
    test('postMessage lands in the run\'s thread as the submitting bot and publishes events', async () => {
        published.length = 0;
        const { auth } = await makeRun();
        const res = await gw.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: { content: 'run finished' } });
        expect(res.statusCode).toBe(201);
        const msg = (await ctx.db.query('SELECT author_id, thread_id, content FROM messages WHERE id = $1', [res.json().id])).rows[0];
        expect(msg).toMatchObject({ content: 'run finished' });
        expect(msg.author_id.trim()).toBe(botId);
        expect(msg.thread_id.trim()).toBe(threadId);

        await waitFor(async () => published.some(e => e.event === 'Message'));
        expect(published.find(e => e.event === 'Message')).toMatchObject({ room: `channel:${channelId}`, data: { content: 'run finished', threadId } });
        expect(published.some(e => e.event === 'ThreadMetadataUpdate')).toBe(true);
    });

    test('files are validated, stored, and attached to a thread message', async () => {
        const { runId, auth } = await makeRun();
        const res = await gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { ...auth, 'content-type': 'text/plain', 'x-agora-filename': encodeURIComponent('results.txt'), 'x-agora-message': encodeURIComponent('Here are the results') },
            payload: Buffer.from('all tests passed\n'),
        });
        expect(res.statusCode).toBe(201);
        const file = res.json();
        expect(file).toMatchObject({ name: 'results.txt', mime: 'text/plain' });

        const row = (await ctx.db.query('SELECT uploader_id, message_id FROM files WHERE id = $1', [file.id])).rows[0];
        expect(row.uploader_id.trim()).toBe(botId);
        const msg = (await ctx.db.query('SELECT content, thread_id FROM messages WHERE id = $1', [row.message_id])).rows[0];
        expect(msg.content).toBe('Here are the results');
        expect(msg.thread_id.trim()).toBe(threadId);
        expect((await ctx.db.query('SELECT artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0].artifact_count).toBe(1);
    });

    describe('uploads are authenticated and size-checked before the body is read', () => {
        const upload = (headers: Record<string, string>, payload: Buffer) => gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { 'content-type': 'text/plain', 'x-agora-filename': 'a.txt', ...headers }, payload,
        });

        test('no token and a bad token are refused with 401 even when the declared body is over the cap', async () => {
            // Old code: Fastify refused a declared length over MAX_FILE_BODY with 413 before authenticate ran
            const huge = String(200 * 1024 * 1024);
            const none = await upload({ 'content-length': huge }, Buffer.from('x'));
            expect(none.statusCode).toBe(401);
            expect(none.json().code).toBe('unauthorized');
            const bad = await upload({ authorization: 'Bearer art_notarealtoken', 'content-length': huge }, Buffer.from('x'));
            expect(bad.statusCode).toBe(401);
            expect(bad.json().code).toBe('unauthorized');
        });

        test('a valid token with a Content-Length over the instance limit is refused before buffering', async () => {
            const { runId, auth } = await makeRun();
            const key = 'files.max_size_bytes';
            const prev = (await ctx.db.query('SELECT value FROM instance_settings WHERE key = $1', [key])).rows[0];
            await ctx.db.query(`INSERT INTO instance_settings (key, value) VALUES ($1, '1000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '1000'::jsonb`, [key]);
            try {
                // Declared 50 MiB (under MAX_FILE_BODY) but the real body is tiny: only the early check can answer 413
                const res = await upload({ ...auth, 'content-length': String(50 * 1024 * 1024) }, Buffer.from('x'));
                expect(res.statusCode).toBe(413);
                expect(res.json()).toEqual({ error: 'File exceeds maximum allowed size', code: 'file_rejected' });
                // Refused before reserveArtifact (the refusal itself counts as one call)
                const row = (await ctx.db.query('SELECT capability_calls, artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0];
                expect(row.capability_calls).toBe(1); // the refusal itself costs one call
                expect(row.artifact_count).toBe(0);
                // A body that streams past the cap without a trustworthy length is cut off with the same answer
                const big = await upload({ ...auth }, Buffer.alloc(5000, 'a'));
                expect(big.statusCode).toBe(413);
                expect(big.json().code).toBe('file_rejected');
                // And a small upload still works
                expect((await upload({ ...auth }, Buffer.from('fine'))).statusCode).toBe(201);
            } finally {
                if (prev) await ctx.db.query('UPDATE instance_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(prev.value)]);
                else await ctx.db.query('DELETE FROM instance_settings WHERE key = $1', [key]);
            }
        });
    });

    describe('chunked uploads on a real socket', () => {
        const chunkedPost = (port: number, headers: Record<string, string>, chunks: Buffer[]) => new Promise<{ status: number; body: string; connection: string | undefined }>((resolve, reject) => {
            const req = http.request({
                host: '127.0.0.1', port, method: 'POST', path: '/v1/files', agent: false,
                headers: { 'content-type': 'text/plain', 'x-agora-filename': 'c.txt', 'transfer-encoding': 'chunked', ...headers },
            }, res => {
                let body = '';
                res.on('data', d => { body += d; });
                res.on('end', () => resolve({ status: res.statusCode!, body, connection: res.headers.connection }));
            });
            // The gateway may close the socket after its 413 while we are still writing
            req.on('error', err => { if ((err as any).code !== 'EPIPE' && (err as any).code !== 'ECONNRESET') reject(err); });
            for (const c of chunks) req.write(c);
            req.end();
        });

        test('an over-cap chunked body gets 413 and Connection: close without crashing the gateway; a normal upload still works', async () => {
            const unhandled: unknown[] = [];
            const onUnhandled = (e: unknown) => unhandled.push(e);
            process.on('uncaughtException', onUnhandled);
            const { auth } = await makeRun();
            const key = 'files.max_size_bytes';
            const prev = (await ctx.db.query('SELECT value FROM instance_settings WHERE key = $1', [key])).rows[0];
            await ctx.db.query(`INSERT INTO instance_settings (key, value) VALUES ($1, '1000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '1000'::jsonb`, [key]);
            await gw.listen({ port: 0, host: '127.0.0.1' });
            try {
                const port = (gw.server.address() as any).port;
                // One chunk far over the cap, no Content-Length
                const over = await chunkedPost(port, auth, [Buffer.alloc(200_000, 'a')]);
                expect(over.status).toBe(413);
                // The limit lookup is slow, so the first chunks are already buffered when the hook returns
                const realQuery = ctx.db.query.bind(ctx.db) as any;
                const slow = vi.spyOn(ctx.db, 'query').mockImplementation(((text: any, ...rest: any[]) => (
                    typeof text === 'string' && text.includes('instance_settings') ? new Promise(r => setTimeout(r, 300)).then(() => realQuery(text, ...rest)) : realQuery(text, ...rest)
                )) as any);
                try {
                    const { auth: a } = await makeRun();
                    const r = await chunkedPost(port, a, [Buffer.alloc(1500, 'a'), Buffer.alloc(1500, 'b'), Buffer.alloc(100_000, 'c')]);
                    expect(r.status).toBe(413);
                } finally { slow.mockRestore(); }
                await new Promise(r => setTimeout(r, 300));
                expect(unhandled).toEqual([]);
                // Raw bytes: headers and one oversize chunk in a single write, then wait
                {
                    const net = await import('node:net');
                    const { auth: a } = await makeRun();
                    const CRLF = '\r\n';
                    const chunk = Buffer.alloc(5000, 'a');
                    const head = ['POST /v1/files HTTP/1.1', 'Host: x', `authorization: ${a.authorization}`, 'content-type: text/plain', 'x-agora-filename: c.txt', 'transfer-encoding: chunked', '', ''].join(CRLF);
                    const wire = Buffer.concat([Buffer.from(head + chunk.length.toString(16) + CRLF), chunk, Buffer.from(CRLF + '0' + CRLF + CRLF)]);
                    const raw = await new Promise<string>((resolve) => {
                        const sock = net.connect(port, '127.0.0.1', () => sock.write(wire));
                        let out = ''; sock.on('data', d => { out += d; }); sock.on('close', () => resolve(out)); sock.on('error', () => resolve(out));
                        setTimeout(() => { sock.destroy(); }, 1500);
                    });
                    expect(raw).toContain('413');
                }
                // Several runs and shapes, so the cut-off lands at different points of the request
                for (let i = 0; i < 20; i++) {
                    const { auth: a } = await makeRun();
                    const r = await chunkedPost(port, a, [Buffer.alloc(1500, 'a'), Buffer.alloc(1500, 'b'), Buffer.alloc(100_000, 'c')]);
                    expect(r.status).toBe(413);
                }
                expect(JSON.parse(over.body)).toEqual({ error: 'File exceeds maximum allowed size', code: 'file_rejected' });
                expect(over.connection).toBe('close');
                await new Promise(r => setTimeout(r, 200));
                expect(unhandled).toEqual([]);
                // Under the cap, chunked, in two chunks: stored
                const ok = await chunkedPost(port, auth, [Buffer.from('hello '), Buffer.from('world')]);
                expect(ok.status).toBe(201);
                // No token, chunked and over the cap: 401, body unread
                expect((await chunkedPost(port, {}, [Buffer.alloc(200_000, 'a')])).status).toBe(401);
            } finally {
                process.off('uncaughtException', onUnhandled);
                if (prev) await ctx.db.query('UPDATE instance_settings SET value = $2::jsonb WHERE key = $1', [key, JSON.stringify(prev.value)]);
                else await ctx.db.query('DELETE FROM instance_settings WHERE key = $1', [key]);
            }
        });

        test('an oversize refusal counts as a call, and at the call cap the client gets 429', async () => {
            const { runId, auth } = await makeRun({ limits: { capabilityCalls: 1 } });
            const key = 'files.max_size_bytes';
            await ctx.db.query(`INSERT INTO instance_settings (key, value) VALUES ($1, '1000'::jsonb) ON CONFLICT (key) DO UPDATE SET value = '1000'::jsonb`, [key]);
            try {
                const first = await gw.inject({ method: 'POST', url: '/v1/files', headers: { ...auth, 'content-type': 'text/plain', 'x-agora-filename': 'a.txt', 'content-length': '5000' }, payload: Buffer.from('x') });
                expect(first.statusCode).toBe(413);
                expect((await ctx.db.query('SELECT capability_calls FROM exec_runs WHERE id = $1', [runId])).rows[0].capability_calls).toBe(1);
                const second = await gw.inject({ method: 'POST', url: '/v1/files', headers: { ...auth, 'content-type': 'text/plain', 'x-agora-filename': 'a.txt', 'content-length': '5000' }, payload: Buffer.from('x') });
                expect(second.statusCode).toBe(429);
                expect(second.json().code).toBe('call_limit');
            } finally {
                await ctx.db.query('UPDATE users SET bot_paused_at = NULL, bot_paused_reason = NULL WHERE id = $1', [botId]); // the call cap paused the bot
                await ctx.db.query(`UPDATE instance_settings SET value = '26214400'::jsonb WHERE key = $1`, [key]);
            }
        });
    });

    test('a .json file is stored raw, not parsed as a request body', async () => {
        const { auth } = await makeRun();
        const res = await gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { ...auth, 'content-type': 'application/json', 'x-agora-filename': 'data.json' },
            payload: Buffer.from('{"a":1}'),
        });
        expect(res.statusCode).toBe(201);
        expect(res.json().mime).toBe('application/json');
    });

    test('disallowed files are rejected and the artifact slot is released', async () => {
        const { runId, auth } = await makeRun();
        const res = await gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { ...auth, 'content-type': 'application/octet-stream', 'x-agora-filename': 'payload.exe' },
            payload: Buffer.from('MZ\x90\x00'),
        });
        expect(res.statusCode).toBeGreaterThanOrEqual(400);
        expect(res.json().code).toBe('file_rejected');
        expect((await ctx.db.query('SELECT artifact_count FROM exec_runs WHERE id = $1', [runId])).rows[0].artifact_count).toBe(0);
    });

    test('artifact cap, missing filename, empty body', async () => {
        const { auth } = await makeRun({ limits: { artifacts: 1 } });
        const post = (name: string, body = 'x') => gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { ...auth, 'content-type': 'text/plain', ...(name ? { 'x-agora-filename': name } : {}) },
            payload: Buffer.from(body),
        });
        expect((await post('a.txt')).statusCode).toBe(201);
        expect((await post('b.txt')).json().code).toBe('artifact_limit');
        const { auth: auth2 } = await makeRun();
        const noName = await gw.inject({ method: 'POST', url: '/v1/files', headers: { ...auth2, 'content-type': 'text/plain' }, payload: Buffer.from('x') });
        expect(noName.json().code).toBe('bad_filename');
    });

    test('spec §14 item 14: an artifact is typed by its content, never by the name it claims', async () => {
        const { auth } = await makeRun({ limits: { maxArtifacts: 10 } });
        const post = (name: string, body: Buffer, type = 'application/octet-stream') => gw.inject({
            method: 'POST', url: '/v1/files',
            headers: { ...auth, 'content-type': type, 'x-agora-filename': encodeURIComponent(name) },
            payload: body,
        });
        const sharp = (await import('sharp')).default;
        const JPEG = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#cc0000' } }).jpeg().toBuffer();
        const BROKEN_JPEG = Buffer.from('ffd8ffe000104a46494600010100000100010000ffdb004300' + '08'.repeat(64) + 'ffd9', 'hex');
        const EXE = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(64), Buffer.from('PE\0\0')]);

        // An HTML file is refused outright: the extension is not on the allowlist
        const html = await post('report.html', Buffer.from('<script>alert(1)</script>'), 'text/html');
        expect(html.statusCode).toBe(415);

        // A program calling itself an image is refused: its bytes are not an allowed type
        const exe = await post('logo.png', EXE);
        expect(exe.statusCode).toBe(415);

        // An image with the right magic bytes but a broken body is a bad upload (415), not a server error
        const broken = await post('broken.jpg', BROKEN_JPEG, 'image/jpeg');
        expect(broken.statusCode).toBe(415);

        // A JPEG calling itself a PNG is stored as what it is, not what it claims
        const jpeg = await post('photo.png', JPEG, 'image/png');
        expect(jpeg.statusCode).toBe(201);
        expect(jpeg.json().mime).toBe('image/jpeg');

        // HTML smuggled in a .txt is stored as plain text and can only be downloaded, never rendered
        const smuggled = await post('notes.txt', Buffer.from('<html><script>alert(1)</script></html>'), 'text/html');
        expect(smuggled.statusCode).toBe(201);
        expect(smuggled.json().mime).toBe('text/plain');
        const download = await ctx.request.get(`/files/${smuggled.json().id}`).set(owner.auth);
        expect(download.status).toBe(200);
        expect(download.headers['content-type']).toContain('text/plain');
        expect(download.headers['content-disposition']).toMatch(/^attachment;/);
        expect(download.headers['x-content-type-options']).toBe('nosniff');
    });

    test('closed thread rejects posts', async () => {
        const parent = await ctx.request.post(`/channels/${channelId}/messages`).set(owner.auth).send({ content: 'soon closed' });
        await waitFor(async () => (await ctx.db.query('SELECT 1 FROM messages WHERE id = $1', [parent.body.id])).rows.length > 0);
        await ctx.db.query('UPDATE messages SET thread_closed_at = NOW() WHERE id = $1', [parent.body.id]);
        const { auth } = await makeRun({ thread: parent.body.id });
        const res = await gw.inject({ method: 'POST', url: '/v1/messages', headers: auth, payload: { content: 'late' } });
        expect(res.statusCode).toBe(409);
        expect(res.json().code).toBe('thread_closed');
    });
});

describe('event bridge allowlist', () => {
    test('only allowlisted events and channel rooms are forwarded', () => {
        expect(isForwardable({ room: 'channel:01ARZ3NDEKTSV4RRFFQ69G5FAV', event: 'Message', data: {} })).toBe(true);
        expect(isForwardable({ room: 'user:01ARZ3NDEKTSV4RRFFQ69G5FAV', event: 'Message', data: {} })).toBe(false);
        expect(isForwardable({ room: 'channel:01ARZ3NDEKTSV4RRFFQ69G5FAV', event: 'Ready', data: {} })).toBe(false);
        expect(isForwardable({ room: 'channel:*', event: 'Message', data: {} })).toBe(false);
    });
});
