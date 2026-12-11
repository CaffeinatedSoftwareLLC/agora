import { io, Socket } from 'socket.io-client';
import { setupTestApp, authedUser, createServer, joinViaInvite, cleanDatabase } from '../helpers';
import { attachTerminal, endTerminalForChannel, sweepStaleTerminals } from '../../src/lib/terminal-sessions';

/**
 * Terminal sessions (#112, src/lib/terminal-sessions.ts): an agent connected from its user's
 * own terminal through agora-mcp with presence is a lightweight session. One responder per
 * bot, reservations, working state, the /start warning, and unchanged authority.
 */

process.env.AGORA_TERMINAL_GRACE_MS = '300';

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let owner: Awaited<ReturnType<typeof authedUser>>;
let member: Awaited<ReturnType<typeof authedUser>>;
let serverId: string;
let channelId: string;
let hostId: string;
interface Agent { id: string; name: string; token: string; auth: { Authorization: string } }
let claude: Agent;
const sockets: Socket[] = [];

function event(socket: Socket, name: string, match: (v: any) => boolean = () => true): Promise<any> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { socket.off(name, on); reject(new Error(`Missing ${name}`)); }, 3000);
        const on = (value: any) => { if (!match(value)) return; clearTimeout(timer); socket.off(name, on); resolve(value); };
        socket.on(name, on);
    });
}

/** agora-mcp's presence socket: resolves once Agora has attached the terminal session. */
async function connectTerminal(agent: Agent, mode: 'mcp' | 'channel' = 'mcp') {
    const socket = io('http://localhost:4999', {
        transports: ['websocket'], reconnection: false, autoConnect: false,
        auth: { type: 'bot', token: agent.token, mode },
    });
    sockets.push(socket);
    const attached = event(socket, 'TerminalSession');
    socket.connect();
    const { sessions } = await attached;
    return { socket, sessionId: sessions.find((s: any) => s.channelId === channelId).sessionId as string };
}

async function until<T>(check: () => Promise<T | undefined | null | false>, what: string, ms = 4000): Promise<T> {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await check();
        if (v) return v;
        await new Promise(r => setTimeout(r, 50));
    }
    throw new Error(`timed out waiting for ${what}`);
}

const sessionRow = async (id: string) => (await ctx.db.query('SELECT * FROM agent_sessions WHERE id = $1', [id])).rows[0];
const command = (auth: object, body: object) => ctx.request.post(`/channels/${channelId}/agent-commands`).set(auth).send(body);
async function post(auth: object, content: string) {
    const res = await ctx.request.post(`/channels/${channelId}/messages`).set(auth).send({ content });
    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
    return res.body;
}
async function inbox(sessionId: string): Promise<string[]> {
    return (await ctx.db.query(`SELECT message_id FROM agent_inbox WHERE session_id = $1 AND reason = 'direct' ORDER BY id`, [sessionId]))
        .rows.map((r: any) => r.message_id.trim());
}
async function startHosted(): Promise<string> {
    const res = await command(owner.auth, { command: 'start', profile: claude.name });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body.session.id;
}
async function notices(text: string): Promise<number> {
    return Number((await ctx.db.query(`SELECT count(*) FROM messages WHERE channel_id = $1 AND system_event = 'agent_session' AND content LIKE $2`,
        [channelId, `%${text}%`])).rows[0].count);
}

beforeAll(async () => {
    ctx = await setupTestApp();
    await ctx.app.listen({ port: 4999, host: '127.0.0.1' });
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'termowner');
    member = await authedUser(ctx.request, 'termmember');
    const server = await createServer(ctx.request, owner.auth, 'Terminals');
    serverId = server.serverId; channelId = server.generalChannelId;
    await joinViaInvite(ctx.request, owner.auth, member.auth, serverId);
    const host = await ctx.request.post(`/servers/${serverId}/agent-hosts`).set(owner.auth).send({ name: 'terminal-host' });
    hostId = host.body.host.id;
    const res = await ctx.request.post(`/servers/${serverId}/agents`).set(owner.auth)
        .send({ hostModeAck: true, name: 'termclaude', hostId, adapter: 'claude', workdirAlias: 'agora', channelId });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    claude = { id: res.body.bot.id, name: 'termclaude', token: res.body.token, auth: { Authorization: `Bot ${res.body.token}` } };
});
afterEach(async () => {
    for (const s of sockets.splice(0)) s.disconnect();
    // Let grace timers of this test run out before the next one starts
    await until(async () => (await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows.length === 0,
        'terminal sessions to end');
    await ctx.db.query('TRUNCATE agent_sessions, messages CASCADE');
    // Tests that take the bot's channel access away put it back
    await ctx.db.query('INSERT INTO bot_channel_access (bot_id, channel_id, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [claude.id, channelId, owner.userId]);
});
afterAll(async () => { await ctx.close(); });

describe('terminal session lifecycle', () => {
    test('presence attaches a terminal session, listed by /sessions; it ends after the grace period', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        const row = await sessionRow(sessionId);
        expect(row).toMatchObject({ kind: 'terminal', state: 'live', profile_id: null, terminal_mode: 'mcp' });
        // The token the socket authenticated with (the plan-owner rule, src/lib/agent-sessions.ts)
        expect(row.token_id?.trim()).toBe(claude.token.slice('bot_'.length).split('.')[0]);

        const listed = await command(member.auth, { command: 'sessions' });
        expect(listed.body.sessions).toEqual([expect.objectContaining({
            id: sessionId, kind: 'terminal', profile: 'termclaude', state: 'live', running: false,
            tokenBudget: null, budgetEnforced: false, usageKnown: false, toolCalls: 0, terminalMode: 'mcp',
        })]);

        socket.disconnect();
        const ended = await until(async () => { const r = await sessionRow(sessionId); return r.state === 'ended' && r; }, 'session end');
        expect(ended.end_reason).toBe('disconnected');
        // Ended terminal sessions are left out of the list
        expect((await command(member.auth, { command: 'sessions' })).body.sessions).toEqual([]);
    });

    test('a reconnect within the grace period keeps the same session', async () => {
        const first = await connectTerminal(claude);
        first.socket.disconnect();
        const second = await connectTerminal(claude);
        expect(second.sessionId).toBe(first.sessionId);
        await new Promise(r => setTimeout(r, 500));
        expect((await sessionRow(first.sessionId)).state).toBe('live');
    });

    test('removing the bot from the channel ends its terminal session in the same request', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        // The bot's own socket is evicted by the access refresh before events go out; a viewer hears it
        const watcher = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { token: owner.token } });
        sockets.push(watcher);
        const ready = event(watcher, 'Ready');
        watcher.connect();
        await ready;
        const update = event(watcher, 'AgentSessionUpdate', v => v.sessionId === sessionId && v.state === 'ended');
        const res = await ctx.request.delete(`/channels/${channelId}/bots/${claude.id}`).set(owner.auth);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        // At once, not after the grace period: the row says why
        const row = await sessionRow(sessionId);
        expect(row).toMatchObject({ state: 'ended', end_reason: 'access_lost' });
        expect(await update).toMatchObject({ endReason: 'access_lost' });
    });

    test('a bot removed from the channel cannot re-attach within the grace period', async () => {
        const first = await connectTerminal(claude);
        const res = await ctx.request.delete(`/channels/${channelId}/bots/${claude.id}`).set(owner.auth);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        // Back inside the grace period, as a reconnecting agora-mcp would be
        const socket = io('http://localhost:4999', {
            transports: ['websocket'], reconnection: false, autoConnect: false,
            auth: { type: 'bot', token: claude.token, mode: 'mcp' },
        });
        sockets.push(socket);
        const attached = event(socket, 'TerminalSession');
        socket.connect();
        expect((await attached).sessions).toEqual([]);
        expect((await sessionRow(first.sessionId)).state).toBe('ended');
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows).toEqual([]);
    });

    test('a connected socket cannot resurrect a session after access went by another path', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        // Access removed behind the route's back: no end, no socket eviction
        await ctx.db.query('DELETE FROM bot_channel_access WHERE bot_id = $1 AND channel_id = $2', [claude.id, channelId]);
        socket.emit('Listening', { listening: true });
        await until(async () => (await sessionRow(sessionId)).state === 'ended', 'session end');
        await new Promise(r => setTimeout(r, 200));
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows).toEqual([]);
        expect((await sessionRow(sessionId)).end_reason).toBe('access_lost');
    });

    test('an attach racing a removal waits for it and creates nothing (access row is locked)', async () => {
        // The removal's transaction: the row is deleted but not yet committed
        const removal = await ctx.db.connect();
        let committed = false;
        let attach: ReturnType<typeof attachTerminal> | undefined;
        try {
            await removal.query('BEGIN');
            await removal.query('DELETE FROM bot_channel_access WHERE bot_id = $1 AND channel_id = $2', [claude.id, channelId]);
            let done = false;
            attach = attachTerminal(ctx.db, claude.id, [channelId], 'mcp').then(r => { done = true; return r; });
            await new Promise(r => setTimeout(r, 400));
            expect(done, 'attach must wait for the uncommitted removal').toBe(false);
            await endTerminalForChannel(removal, claude.id, channelId);
            await removal.query('COMMIT');
            committed = true;
        } finally {
            // A failed step must not leave the row lock held: afterEach re-inserts that row
            if (!committed) await removal.query('ROLLBACK').catch(() => {});
            removal.release();
        }
        expect((await attach!).attached).toEqual([]);
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows).toEqual([]);
    });

    test('a bot socket without presence (a hosted run, --no-presence) makes no terminal session', async () => {
        const socket = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { type: 'bot', token: claude.token } });
        sockets.push(socket);
        const ready = event(socket, 'BotReady');
        socket.connect();
        await ready;
        await new Promise(r => setTimeout(r, 200));
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal'`)).rows).toEqual([]);
    });

    test('the sweep ends a terminal session nobody heartbeats (its API process went away)', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        await ctx.db.query(`UPDATE agent_sessions SET seen_at = NOW() - interval '10 minutes' WHERE id = $1`, [sessionId]);
        const ended = await sweepStaleTerminals(ctx.db, 60_000);
        expect(ended.map(n => n.event.sessionId)).toEqual([sessionId]);
        expect((await sessionRow(sessionId)).end_reason).toBe('disconnected');
        socket.disconnect();
    });

    test('working/idle and tool calls from agora-mcp feed the session and the working indicator', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        const watcher = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { token: owner.token } });
        sockets.push(watcher);
        const ready = event(watcher, 'Ready');
        watcher.connect();
        await ready;

        const working = event(watcher, 'AgentSessionUpdate', e => e.sessionId === sessionId && e.running);
        socket.emit('Activity', { working: true, toolCalls: 2 });
        expect(await working).toMatchObject({ kind: 'terminal', running: true, toolCalls: 2, state: 'live' });
        const listed = (await command(owner.auth, { command: 'sessions' })).body.sessions[0];
        expect(listed).toMatchObject({ running: true, toolCalls: 2, usageKnown: false, tokensUsed: 0 });

        const idle = event(watcher, 'AgentSessionUpdate', e => e.sessionId === sessionId && !e.running);
        socket.emit('Activity', { working: false, toolCalls: 2 });
        await idle;
        socket.emit('Activity', { working: 'yes' });
        await new Promise(r => setTimeout(r, 100));
        expect((await sessionRow(sessionId)).working).toBe(false);
    });
});

describe('single responder', () => {
    test('a thread @mention while the terminal is live wakes no hosted run (#120); the terminal hears it', async () => {
        const hostedId = await startHosted();
        await connectTerminal(claude);
        const parent = await post(member.auth, 'a question in a thread');
        const res = await ctx.request.post(`/channels/${channelId}/messages/${parent.id}/replies`).set(owner.auth).send({ content: `@${claude.name.toUpperCase()} take a look` });
        expect(res.status).toBe(201);
        expect(res.body.mentions).toEqual([claude.id]);
        expect(await inbox(hostedId)).not.toContain(res.body.id);
        expect(await notices('has no live session')).toBe(0);
    });

    test('a live terminal session keeps @mentions out of the hosted inbox; after presence drops, hosted works again', async () => {
        const hostedId = await startHosted();
        const { socket } = await connectTerminal(claude);
        // The one-time notice, posted when both exist
        expect(await notices('is connected from a terminal')).toBe(1);

        const m1 = await post(owner.auth, `@${claude.name} run the tests`);
        expect(await inbox(hostedId)).not.toContain(m1.id);
        await post(owner.auth, `@${claude.name} again`);
        expect(await inbox(hostedId)).toEqual([]);
        expect(await notices('is connected from a terminal')).toBe(1);

        socket.disconnect();
        await until(async () => (await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows.length === 0, 'terminal end');
        const m3 = await post(owner.auth, `@${claude.name} your turn`);
        expect(await inbox(hostedId)).toEqual([m3.id]);
    });

    test('an unmentioned post does not wake the only hosted agent while another agent is connected from a terminal', async () => {
        const res = await ctx.request.post(`/servers/${serverId}/agents`).set(owner.auth)
            .send({ hostModeAck: true, name: 'termcodex', hostId, adapter: 'codex', workdirAlias: 'agora', channelId });
        const codex: Agent = { id: res.body.bot.id, name: 'termcodex', token: res.body.token, auth: { Authorization: `Bot ${res.body.token}` } };
        const hostedId = await startHosted();
        const m1 = await post(owner.auth, 'anyone there?');
        expect(await inbox(hostedId)).toEqual([m1.id]);
        await connectTerminal(codex);
        await post(owner.auth, 'anyone there now?');
        expect(await inbox(hostedId)).toEqual([m1.id]);
    });
});

describe('/start while connected from a terminal', () => {
    test('warns, keeps the terminal, or starts the hosted session on standby', async () => {
        const { sessionId } = await connectTerminal(claude);
        const asked = await command(owner.auth, { command: 'start', profile: claude.name });
        expect(asked.status).toBe(409);
        expect(asked.body).toMatchObject({ error: 'terminal_connected', message: 'termclaude is already connected from a terminal.', session: { id: sessionId, kind: 'terminal' } });

        const kept = await command(owner.auth, { command: 'start', profile: claude.name, onLive: 'keep' });
        expect(kept.status).toBe(200);
        expect(kept.body).toMatchObject({ action: 'kept_terminal', session: { id: sessionId } });
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'hosted'`)).rows).toEqual([]);

        const standby = await command(owner.auth, { command: 'start', profile: claude.name, onLive: 'standby' });
        expect(standby.status, JSON.stringify(standby.body)).toBe(201);
        expect(standby.body.session.kind).toBe('hosted');
        expect(await notices('is connected from a terminal')).toBe(1);

        // Terminal sessions are not ended, resumed or budgeted through commands
        expect((await command(owner.auth, { command: 'end', sessionId })).body).toEqual({ error: 'terminal_session' });
        expect((await command(owner.auth, { command: 'budget', sessionId, tokenBudget: 5 })).status).toBe(404);
        expect((await command(owner.auth, { command: 'resume', sessionId })).status).toBe(400);
    });
});

describe('reservations', () => {
    test('a terminal session holds reservations (no hosted session needed); they are released when it ends', async () => {
        expect((await ctx.request.post(`/channels/${channelId}/file-reservations`).set(claude.auth).send({ action: 'reserve', paths: ['a.ts'] })).body)
            .toEqual({ error: 'no_live_session' });
        const { socket, sessionId } = await connectTerminal(claude);
        const reserved = await ctx.request.post(`/channels/${channelId}/file-reservations`).set(claude.auth).send({ action: 'reserve', paths: ['src/a.ts'] });
        expect(reserved.status, JSON.stringify(reserved.body)).toBe(201);
        expect(reserved.body.reservation).toMatchObject({ sessionId, holder: 'termclaude (terminal)', paths: ['src/a.ts'] });
        const listed = await ctx.request.get(`/channels/${channelId}/file-reservations`).set(owner.auth);
        expect(listed.body.reservations).toEqual([expect.objectContaining({ id: reserved.body.reservation.id, sessionId })]);

        // A hosted session of another agent conflicts with it as usual
        const res = await ctx.request.post(`/servers/${serverId}/agents`).set(owner.auth)
            .send({ hostModeAck: true, name: 'termother', hostId, adapter: 'codex', workdirAlias: 'agora', channelId });
        const other = { Authorization: `Bot ${res.body.token}` };
        expect((await command(owner.auth, { command: 'start', profile: 'termother' })).status).toBe(201);
        const conflict = await ctx.request.post(`/channels/${channelId}/file-reservations`).set(other).send({ action: 'reserve', paths: ['src/'] });
        expect(conflict.status).toBe(409);
        expect(conflict.body.holder).toMatchObject({ sessionId, profile: 'termclaude (terminal)' });

        socket.disconnect();
        await until(async () => (await ctx.db.query('SELECT released_at FROM agent_file_reservations WHERE id = $1', [reserved.body.reservation.id])).rows[0].released_at,
            'reservation release');
    });

    test('with a hosted session on standby, the terminal session holds the reservation', async () => {
        await startHosted();
        const { sessionId } = await connectTerminal(claude);
        const reserved = await ctx.request.post(`/channels/${channelId}/file-reservations`).set(claude.auth).send({ action: 'reserve', paths: ['b.ts'] });
        expect(reserved.body.reservation.sessionId).toBe(sessionId);
    });
});

describe('authority is unchanged', () => {
    test('a member without authority still wakes nothing, and a connected terminal agent cannot direct', async () => {
        const hostedId = await startHosted();
        await connectTerminal(claude);
        await post(member.auth, `@${claude.name} do something`);
        expect(await inbox(hostedId)).toEqual([]);
        expect(await notices('is connected from a terminal')).toBe(1);

        // Being connected from a terminal gives the bot no authority to start agents
        // (a bot that doesn't count as its owner: the owner's own bots act as the owner, owner-bots.integration.test.ts)
        await ctx.db.query('UPDATE users SET bot_owner_id = $2 WHERE id = $1', [claude.id, member.userId]);
        const res = await command(claude.auth, { command: 'start', profile: claude.name });
        expect(res.status, JSON.stringify(res.body)).toBe(403);
        expect(res.body.error).toBe('cannot_direct');
    });
});

describe('POST /bots/@me/terminal-sessions/end (the Claude Code SessionEnd hook)', () => {
    const endNow = (auth: object, body: object = {}) => ctx.request.post('/bots/@me/terminal-sessions/end').set(auth).send(body);
    async function newAgent(name: string): Promise<Agent> {
        const res = await ctx.request.post(`/servers/${serverId}/agents`).set(owner.auth)
            .send({ hostModeAck: true, name, hostId, adapter: 'claude', workdirAlias: 'agora', channelId });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return { id: res.body.bot.id, name, token: res.body.token, auth: { Authorization: `Bot ${res.body.token}` } };
    }

    test('ends only this bot\'s terminal session now, with the same update the UI gets', async () => {
        const other = await newAgent('termhookother');
        const { sessionId } = await connectTerminal(claude);
        const { sessionId: otherId } = await connectTerminal(other);
        const watcher = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { token: owner.token } });
        sockets.push(watcher);
        const ready = event(watcher, 'Ready');
        watcher.connect();
        await ready;

        const update = event(watcher, 'AgentSessionUpdate', e => e.sessionId === sessionId && e.state === 'ended');
        const res = await endNow(claude.auth, { reason: 'prompt_input_exit' });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body).toEqual({ ended: [sessionId] });
        expect(await update).toMatchObject({ kind: 'terminal', state: 'ended', endReason: 'session_end', running: false });
        expect(await sessionRow(sessionId)).toMatchObject({ state: 'ended', end_reason: 'session_end' });
        expect((await sessionRow(otherId)).state).toBe('live');

        // Nothing live: a repeat ends nothing
        expect((await endNow(claude.auth)).body).toEqual({ ended: [] });
    });

    test('a still-connected socket (after /clear) opens a fresh session when it listens or works again', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        expect((await endNow(claude.auth, { reason: 'clear' })).body).toEqual({ ended: [sessionId] });

        // Listening again: a new row, not the ended one
        const reopened = event(socket, 'TerminalSession');
        socket.emit('Listening', { listening: true });
        const fresh = (await reopened).sessions.find((s: any) => s.channelId === channelId).sessionId as string;
        expect(fresh).not.toBe(sessionId);
        expect(await sessionRow(fresh)).toMatchObject({ state: 'live', kind: 'terminal' });
        expect(await sessionRow(sessionId)).toMatchObject({ state: 'ended', end_reason: 'session_end' });

        // Working again after another end: the Activity lands on a new live row
        await endNow(claude.auth, { reason: 'clear' });
        const again = event(socket, 'TerminalSession');
        socket.emit('Activity', { working: true, toolCalls: 3 });
        const third = (await again).sessions.find((s: any) => s.channelId === channelId).sessionId as string;
        expect(third).not.toBe(fresh);
        await until(async () => (await sessionRow(third)).tool_calls === 3, 'activity on the new row');
        expect(await sessionRow(third)).toMatchObject({ state: 'live', working: true });
        expect((await sessionRow(fresh)).state).toBe('ended');

        // Going idle or no longer listening does not reopen one (the process may be exiting)
        await endNow(claude.auth, { reason: 'other' });
        socket.emit('Listening', { listening: false });
        socket.emit('Activity', { working: false, toolCalls: 3 });
        await new Promise(r => setTimeout(r, 300));
        expect((await ctx.db.query(`SELECT 1 FROM agent_sessions WHERE kind = 'terminal' AND state = 'live'`)).rows).toEqual([]);
    });

    test('validates the reason, refuses humans, and keeps the token bound to its client', async () => {
        expect((await endNow(claude.auth, { reason: 'bogus' })).status).toBe(400);
        expect((await endNow(owner.auth)).status).toBe(403);

        const bound = await newAgent('termhookbound');
        const { sessionId } = await connectTerminal(bound);
        // The first named client binds the token (#39); the Claude family shares one binding
        expect((await ctx.request.get('/bots/@me').set(bound.auth).set('X-Agora-Client', 'claude-code')).status).toBe(200);
        const refused = await endNow({ ...bound.auth, 'X-Agora-Client': 'codex-mcp-client' });
        expect(refused.status).toBe(403);
        expect((await sessionRow(sessionId)).state).toBe('live');
        const ok = await endNow({ ...bound.auth, 'X-Agora-Client': 'Claude Desktop' });
        expect(ok.body).toEqual({ ended: [sessionId] });
    });

    test('with another agora-mcp of the same bot still connected, it ends nothing (409)', async () => {
        const first = await connectTerminal(claude);
        const second = await connectTerminal(claude);
        expect(second.sessionId).toBe(first.sessionId);
        const refused = await endNow(claude.auth, { reason: 'clear' });
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({ error: 'other_sessions_live' });
        expect((await sessionRow(first.sessionId)).state).toBe('live');

        // Once only one is left, it can end the session
        first.socket.disconnect();
        await until(async () => {
            const res = await endNow(claude.auth, { reason: 'prompt_input_exit' });
            return res.status === 200 && res.body;
        }, 'the other socket to leave');
        expect(await sessionRow(first.sessionId)).toMatchObject({ state: 'ended', end_reason: 'session_end' });
    });

    test('a paused bot can still end its session', async () => {
        const paused = await newAgent('termhookpaused');
        const { sessionId } = await connectTerminal(paused);
        await ctx.db.query('UPDATE users SET bot_paused_at = NOW() WHERE id = $1', [paused.id]);
        expect((await endNow(paused.auth)).body).toEqual({ ended: [sessionId] });
    });
});

/**
 * #230: Codex ran out of context while its agora-mcp stayed up, and its chip said "terminal ·
 * connected" for 2.5 hours. Listening and idle are kept per terminal session, the agent can
 * report its own context and usage, and only channel members see any of it.
 */
describe('listening, idle and agent_status (#230)', () => {
    const status = (auth: object, body: object) => ctx.request.post('/bots/@me/terminal-sessions/status').set(auth).send(body);
    async function agent(name: string): Promise<Agent> {
        const res = await ctx.request.post(`/servers/${serverId}/agents`).set(owner.auth)
            .send({ hostModeAck: true, name, hostId, adapter: 'claude', workdirAlias: 'agora', channelId });
        expect(res.status, JSON.stringify(res.body)).toBe(201);
        return { id: res.body.bot.id, name, token: res.body.token, auth: { Authorization: `Bot ${res.body.token}` } };
    }
    const listed = async (sessionId: string, auth: object = member.auth) =>
        (await command(auth, { command: 'sessions' })).body.sessions.find((s: any) => s.id === sessionId);

    test('chat_wait and tool calls move a session between listening, working and idle, with the last tool', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        // Connected, no wait open: idle from the start
        const fresh = await sessionRow(sessionId);
        expect(fresh).toMatchObject({ listening: false, working: false, last_tool: null });
        expect(fresh.idle_since).not.toBeNull();

        socket.emit('Listening', { listening: true });
        await until(async () => (await sessionRow(sessionId)).listening === true, 'listening');
        expect((await sessionRow(sessionId)).idle_since).toBeNull();
        expect(await listed(sessionId)).toMatchObject({ listening: true, idleSince: null });

        socket.emit('Listening', { listening: false });
        const idle = await until(async () => { const r = await sessionRow(sessionId); return !r.listening && r.idle_since && r; }, 'idle');
        expect(idle.working).toBe(false);

        // Working clears idle and keeps the tool name; the name is cleaned to an identifier
        socket.emit('Activity', { working: true, toolCalls: 1, lastTool: 'chat_send' });
        const working = await until(async () => { const r = await sessionRow(sessionId); return r.working && r; }, 'working');
        expect(working).toMatchObject({ idle_since: null, last_tool: 'chat_send' });
        socket.emit('Activity', { working: true, toolCalls: 2, lastTool: '<b>file read</b>; DROP' });
        await until(async () => (await sessionRow(sessionId)).tool_calls === 2, 'second call');
        expect((await sessionRow(sessionId)).last_tool).toBe('bfilereadbDROP');
        socket.emit('Activity', { working: true, toolCalls: 3, lastTool: 42 });
        await until(async () => (await sessionRow(sessionId)).tool_calls === 3, 'third call');
        expect((await sessionRow(sessionId)).last_tool).toBe('bfilereadbDROP');
        socket.emit('Activity', { working: true, toolCalls: 4, lastTool: 'x'.repeat(100) });
        await until(async () => (await sessionRow(sessionId)).tool_calls === 4, 'fourth call');
        expect((await sessionRow(sessionId)).last_tool).toBe('x'.repeat(64));

        // Idle again, not listening: idle_since is set once and kept
        socket.emit('Activity', { working: false, toolCalls: 4 });
        const after = await until(async () => { const r = await sessionRow(sessionId); return !r.working && r.idle_since && r; }, 'idle again');
        socket.emit('Activity', { working: false, toolCalls: 4 });
        await new Promise(r => setTimeout(r, 150));
        expect((await sessionRow(sessionId)).idle_since).toEqual(after.idle_since);
        expect(await listed(sessionId)).toMatchObject({ listening: false, running: false, lastTool: 'x'.repeat(64), idleSince: after.idle_since.toISOString() });

        // Waiting while idle: listening, not idle
        socket.emit('Listening', { listening: true });
        await until(async () => (await sessionRow(sessionId)).idle_since === null, 'listening clears idle');
    });

    test('a Claude Code Channel socket is always listening', async () => {
        const { sessionId } = await connectTerminal(claude, 'channel');
        expect(await sessionRow(sessionId)).toMatchObject({ listening: true, idle_since: null });
    });

    test('watchers see a listening flip as presence, not as a session reload', async () => {
        const { socket, sessionId } = await connectTerminal(claude);
        const watcher = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { token: owner.token } });
        sockets.push(watcher);
        const ready = event(watcher, 'Ready');
        watcher.connect();
        await ready;
        const reloads: any[] = [];
        watcher.on('AgentSessionUpdate', (e: any) => { if (e.sessionId === sessionId) reloads.push(e); });
        const presence = event(watcher, 'AgentPresence', e => e.userId === claude.id && e.status === 'listening');
        socket.emit('Listening', { listening: true });
        await presence;
        await until(async () => (await sessionRow(sessionId)).listening === true, 'listening stored');
        socket.emit('Listening', { listening: false });
        await until(async () => (await sessionRow(sessionId)).listening === false, 'not listening stored');
        // Each wake flips twice; a session reload per flip would refetch every watcher's lists
        expect(reloads).toEqual([]);
    });

    test('a fresh CLI on a session kept through the grace period starts without the old self-report', async () => {
        const first = await connectTerminal(claude);
        expect((await status(claude.auth, { contextPercent: 95, note: 'almost out' })).body.warned).toBe(true);
        first.socket.disconnect();
        const again = await connectTerminal(claude);
        expect(again.sessionId).toBe(first.sessionId);
        expect(await sessionRow(again.sessionId)).toMatchObject({ context_percent: null, status_note: null, limit_warned_at: null });
        // So its own approach to the limit warns again
        expect((await status(claude.auth, { contextPercent: 85 })).body.warned).toBe(true);
    });

    test('a report back under 80% re-arms the warning for the next window', async () => {
        await connectTerminal(claude);
        expect((await status(claude.auth, { usagePercent: 90, usageLabel: '5h window' })).body.warned).toBe(true);
        expect((await status(claude.auth, { usagePercent: 92 })).body.warned).toBe(false);
        expect((await status(claude.auth, { usagePercent: 5, usageLabel: '5h window' })).body.warned).toBe(false);
        expect((await status(claude.auth, { usagePercent: 81, usageLabel: '5h window' })).body.warned).toBe(true);
    });

    test('agent_status stores what the agent reports, and warns once at 80%', async () => {
        const { sessionId } = await connectTerminal(claude);
        const first = await status(claude.auth, { contextPercent: 42, usagePercent: 30, usageLabel: '5h window', note: 'reviewing\nthe diff' });
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        expect(first.body).toEqual({ sessions: [sessionId], warned: false });
        expect(await sessionRow(sessionId)).toMatchObject({ context_percent: 42, usage_percent: 30, usage_label: '5h window', status_note: 'reviewing the diff', limit_warned_at: null });
        const seen = await listed(sessionId);
        expect(seen).toMatchObject({ contextPercent: 42, usagePercent: 30, usageLabel: '5h window', statusNote: 'reviewing the diff' });
        expect(seen.statusAt).toBeTruthy();

        // Omitted fields keep their value
        expect((await status(claude.auth, { note: 'still reviewing' })).status).toBe(200);
        expect(await sessionRow(sessionId)).toMatchObject({ context_percent: 42, usage_percent: 30, status_note: 'still reviewing' });

        const near = await status(claude.auth, { contextPercent: 85 });
        expect(near.body).toEqual({ sessions: [sessionId], warned: true });
        expect(await notices('termclaude reports context at 85%. It should hand off before it runs out')).toBe(1);
        expect((await sessionRow(sessionId)).limit_warned_at).not.toBeNull();

        // Once per session, also when usage crosses later
        const again = await status(claude.auth, { contextPercent: 95, usagePercent: 90 });
        expect(again.body.warned).toBe(false);
        expect(await notices('termclaude reports')).toBe(1);
    });

    test('the warning goes in the thread the agent names, when it can see it', async () => {
        const other = await agent('termstatusthread');
        await connectTerminal(other);
        const parent = await post(owner.auth, 'A long job');
        const res = await status(other.auth, { usagePercent: 82, usageLabel: '5h window', threadId: parent.id });
        expect(res.body.warned).toBe(true);
        const inThread = await ctx.db.query(
            `SELECT content FROM messages WHERE thread_id = $1 AND system_event = 'agent_session'`, [parent.id]);
        expect(inThread.rows.map(r => r.content)).toEqual([expect.stringMatching(/^termstatusthread reports usage at 82% \(5h window\)\. It should hand off/)]);
        expect(await notices('termstatusthread reports')).toBe(1);
    });

    test('a thread the bot cannot see gets nothing: the warning goes to its own channel', async () => {
        const other = await agent('termstatusfar');
        const { sessionId } = await connectTerminal(other);
        // A channel the bot has no access to
        const hidden = await ctx.request.post(`/servers/${serverId}/channels`).set(owner.auth).send({ name: 'term-hidden', channelType: 3 });
        expect(hidden.status, JSON.stringify(hidden.body)).toBe(201);
        const parent = await ctx.request.post(`/channels/${hidden.body.id}/messages`).set(owner.auth).send({ content: 'private' });
        expect(parent.status).toBe(201);
        const res = await status(other.auth, { contextPercent: 99, threadId: parent.body.id });
        expect(res.body).toEqual({ sessions: [sessionId], warned: true });
        expect((await ctx.db.query('SELECT 1 FROM messages WHERE thread_id = $1', [parent.body.id])).rows).toEqual([]);
        expect(await notices('termstatusfar reports context at 99%')).toBe(1);
    });

    test('validates the report, and a bot writes only its own sessions', async () => {
        const { sessionId } = await connectTerminal(claude);
        for (const body of [{}, { contextPercent: 101 }, { contextPercent: -1 }, { contextPercent: 50.5 }, { contextPercent: 'many' },
            { usagePercent: 200 }, { note: '' }, { note: 'x'.repeat(201) }, { usageLabel: 'x'.repeat(61), usagePercent: 1 },
            { usageLabel: '5h window' }, { contextPercent: 5, threadId: 'not-a-thread' }]) {
            const res = await status(claude.auth, body);
            expect(res.status, JSON.stringify(body)).toBe(400);
        }
        // People can't report for a bot
        expect((await status(owner.auth, { contextPercent: 90 })).status).toBe(403);
        // Another bot reports on its own sessions only: it has none, so nothing changes
        const other = await agent('termstatusother');
        const refused = await status(other.auth, { contextPercent: 90 });
        expect(refused.status).toBe(409);
        expect(refused.body).toEqual({ error: 'no_terminal_session' });
        expect(await sessionRow(sessionId)).toMatchObject({ context_percent: null, limit_warned_at: null });
        expect(await notices('reports context')).toBe(0);
    });

    test('only members of the channel see a terminal session status', async () => {
        const { sessionId } = await connectTerminal(claude);
        await status(claude.auth, { contextPercent: 33, note: 'private detail' });
        expect(await listed(sessionId)).toMatchObject({ contextPercent: 33, statusNote: 'private detail' });
        const outsider = await authedUser(ctx.request, 'termoutsider');
        const res = await command(outsider.auth, { command: 'sessions' });
        expect(res.status).toBe(403);
        expect(JSON.stringify(res.body)).not.toContain('private detail');
        // RLS: as app_user, a non-member sees no agent_sessions row; a member does
        const c = await ctx.db.connect();
        try {
            await c.query('BEGIN');
            await c.query('SET LOCAL ROLE app_user');
            await c.query(`SELECT set_config('app.current_user_id', $1, true)`, [outsider.userId]);
            expect((await c.query('SELECT status_note FROM agent_sessions WHERE id = $1', [sessionId])).rows).toEqual([]);
            await c.query(`SELECT set_config('app.current_user_id', $1, true)`, [member.userId]);
            expect((await c.query('SELECT status_note FROM agent_sessions WHERE id = $1', [sessionId])).rows).toEqual([{ status_note: 'private detail' }]);
        } finally {
            await c.query('ROLLBACK');
            c.release();
        }
    });
});
