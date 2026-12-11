import { FastifyInstance } from 'fastify';
import { canViewChannel } from '../lib/channel-access';
import { asService } from '../lib/agent-sessions';
import { endTerminalSessionNow, limitNotice, storeTerminalStatus, type LimitWarning } from '../lib/terminal-sessions';
import { postNotice, postSessionNotice, sessionUpdate, type Notice } from '../lib/agent-runs';
import { agentPresence } from '../lib/agent-presence';

/** The endpoints a bot calls about itself (bot auth): its identity, terminal sessions and read cursors. */
export async function botSelfRoutes(app: FastifyInstance) {
    // GET /bots/@me → 200 { id, username, serverId, channels }
    app.get('/bots/@me', async (request, reply) => {
        const userId = request.userId;
        const isBot = request.isBot;
        const db = request.dbClient!;

        if (!isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }

        const botRow = await db.query(
            'SELECT id, username, server_id, avatar_url, bot_paused_at, bot_paused_reason FROM users WHERE id = $1 AND bot = true',
            [userId]
        );
        if (!botRow.rows[0]) {
            return reply.status(404).send({ error: 'Bot not found' });
        }

        const channelsResult = await db.query(
            `SELECT c.id, c.name, c.channel_type
             FROM bot_channel_access bca
             JOIN channels c ON c.id = bca.channel_id
             WHERE bca.bot_id = $1`,
            [userId]
        );

        return reply.status(200).send({
            id: botRow.rows[0].id.trim(),
            username: botRow.rows[0].username,
            serverId: botRow.rows[0].server_id?.trim() || null,
            bot: true,
            avatarUrl: botRow.rows[0].avatar_url || null,
            paused: !!botRow.rows[0].bot_paused_at,
            pausedReason: botRow.rows[0].bot_paused_reason || null,
            channels: channelsResult.rows.map((c: any) => ({
                id: c.id.trim(),
                name: c.name,
                channelType: c.channel_type,
            })),
        });
    });

    // POST /bots/@me/terminal-sessions/end { reason? } → 200 { ended: [sessionId] }
    // The agent's session is over (agora-mcp's Claude Code SessionEnd hook, docs/claude-code-hooks.md):
    // end its terminal sessions now rather than after the disconnect grace period. `reason` is
    // Claude Code's SessionEnd reason; after `clear` agora-mcp stays connected and its next
    // chat_wait or tool call opens a fresh terminal session (src/gateway.ts).
    app.post('/bots/@me/terminal-sessions/end', {
        schema: {
            body: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    reason: { type: 'string', enum: ['clear', 'resume', 'logout', 'prompt_input_exit', 'other'] },
                },
            },
        },
    }, async (request, reply) => {
        if (!request.isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }
        const db = request.dbClient!;
        const botId = request.userId!.trim();
        // The bot's terminal sessions are shared by all its connected agora-mcp processes (one
        // user-scope bot in two Claude Code windows). With another one still connected, ending
        // them would leave it without a session it may never re-attach (it is idle, or already
        // inside chat_wait); the disconnect grace period ends this one instead.
        if (agentPresence.socketCount(botId) > 1) {
            return reply.status(409).send({ error: 'other_sessions_live' });
        }
        // agent_sessions is read-only to app_user; terminal rows are written as the table owner
        const notices = await asService(db, () => endTerminalSessionNow(db, botId));
        request.pendingEvents ??= [];
        for (const n of notices) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
        return reply.status(200).send({ ended: notices.map(n => n.event.sessionId) });
    });

    // POST /bots/@me/terminal-sessions/status { contextPercent?, usagePercent?, usageLabel?, note?, threadId? }
    //   → 200 { sessions: [sessionId], warned: boolean }
    // agora-mcp's agent_status tool (#230, docs/agent-sessions.md "Terminal sessions"): a terminal
    // agent reports how much of its context window and plan/usage window it has used, and a short
    // note. Stored on its live terminal sessions (omitted fields keep their value). The first time
    // a session reaches 80% of either, one notice asks it to hand off: in `threadId` when the bot
    // can see that thread, else in each channel of the sessions that crossed. Hosted sessions have
    // no row here (their runs report tokens themselves): 409 no_terminal_session.
    app.post('/bots/@me/terminal-sessions/status', {
        schema: {
            body: {
                type: 'object',
                additionalProperties: false,
                anyOf: [{ required: ['contextPercent'] }, { required: ['usagePercent'] }, { required: ['note'] }],
                properties: {
                    contextPercent: { type: 'integer', minimum: 0, maximum: 100 },
                    usagePercent: { type: 'integer', minimum: 0, maximum: 100 },
                    usageLabel: { type: 'string', minLength: 1, maxLength: 60 },
                    note: { type: 'string', minLength: 1, maxLength: 200 },
                    threadId: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
                },
            },
        },
    }, async (request, reply) => {
        if (!request.isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }
        const db = request.dbClient!;
        const botId = request.userId!.trim();
        const b = request.body as { contextPercent?: number; usagePercent?: number; usageLabel?: string; note?: string; threadId?: string };
        // Shown in the UI and in notices: one line, no control characters
        const line = (text: string | undefined) => {
            const clean = text?.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
            return clean ? clean : undefined;
        };
        const status = { contextPercent: b.contextPercent, usagePercent: b.usagePercent, usageLabel: line(b.usageLabel), note: line(b.note) };

        // The thread is looked up as the bot (RLS), and must be in a channel it has access to
        let thread: { id: string; channelId: string } | null = null;
        if (b.threadId) {
            const row = (await db.query(
                'SELECT channel_id FROM messages WHERE id = $1 AND thread_id IS NULL AND deleted_at IS NULL', [b.threadId])).rows[0];
            if (row && (await canViewChannel(db, row.channel_id.trim(), botId, true)).allowed) {
                thread = { id: b.threadId, channelId: row.channel_id.trim() };
            }
        }

        // agent_sessions is read-only to app_user; terminal rows are written as the table owner
        const notices = await asService(db, async () => {
            const { updated, warn } = await storeTerminalStatus(db, botId, status);
            if (updated.length === 0) return null;
            const out: Notice[] = [];
            for (const id of updated) out.push(await sessionUpdate(db, id, false));
            if (warn.length > 0) {
                const name = (await db.query('SELECT username FROM users WHERE id = $1', [botId])).rows[0]?.username ?? 'This agent';
                // The highest figures any warned session reported
                const top = (pick: (w: LimitWarning) => number | null) => warn.reduce<number | null>((m, w) => {
                    const v = pick(w); return v === null ? m : Math.max(m ?? v, v);
                }, null);
                const label = warn.find(w => w.usageLabel)?.usageLabel ?? null;
                if (thread) {
                    out.push(...await postSessionNotice(db, thread.channelId, thread.id, limitNotice(name, top(w => w.contextPercent), top(w => w.usagePercent), label)));
                } else {
                    for (const w of warn) out.push(await postNotice(db, w.channelId, limitNotice(name, w.contextPercent, w.usagePercent, w.usageLabel)));
                }
            }
            return { out, updated, warned: warn.length > 0 };
        });
        if (!notices) return reply.status(409).send({ error: 'no_terminal_session' });
        request.pendingEvents ??= [];
        for (const n of notices.out) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
        return reply.status(200).send({ sessions: notices.updated, warned: notices.warned });
    });

    // ─── Bot Cursor Management (bot auth) ───

    // GET /bots/@me/cursors → 200 [{ channelId, lastReadId, updatedAt }]
    app.get('/bots/@me/cursors', async (request, reply) => {
        const userId = request.userId;
        const isBot = request.isBot;
        const db = request.dbClient!;

        if (!isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }

        const result = await db.query(
            `SELECT channel_id, last_read_id, updated_at
             FROM bot_read_cursors
             WHERE bot_id = $1`,
            [userId]
        );

        const cursors = result.rows.map((r: any) => ({
            channelId: r.channel_id.trim(),
            lastReadId: r.last_read_id.trim(),
            updatedAt: r.updated_at,
        }));

        return reply.status(200).send(cursors);
    });

    // PUT /bots/@me/cursors/:channelId → 200 { channelId, lastReadId }
    app.put('/bots/@me/cursors/:channelId', {
        schema: {
            body: {
                type: 'object',
                required: ['lastReadId'],
                properties: {
                    lastReadId: { type: 'string', minLength: 26, maxLength: 26 },
                },
            },
        },
    }, async (request, reply) => {
        const { channelId } = request.params as any;
        const userId = request.userId;
        const isBot = request.isBot;
        const { lastReadId } = request.body as any;
        const db = request.dbClient!;

        if (!isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }

        // Verify bot has access to this channel
        const access = await db.query(
            'SELECT 1 FROM bot_channel_access WHERE bot_id = $1 AND channel_id = $2',
            [userId, channelId]
        );
        if (access.rows.length === 0) {
            return reply.status(403).send({ error: 'Bot does not have access to this channel' });
        }

        await db.query(
            `INSERT INTO bot_read_cursors (bot_id, channel_id, last_read_id, updated_at)
             VALUES ($1, $2, $3, NOW())
             ON CONFLICT (bot_id, channel_id) DO UPDATE
                SET last_read_id = $3, updated_at = NOW()`,
            [userId, channelId, lastReadId]
        );

        return reply.status(200).send({
            channelId: channelId.trim(),
            lastReadId: lastReadId.trim(),
        });
    });

    // GET /bots/@me/thread-cursors → 200 [{ threadId, channelId, lastReadId, updatedAt }]
    app.get('/bots/@me/thread-cursors', async (request, reply) => {
        const userId = request.userId;
        const isBot = request.isBot;
        const db = request.dbClient!;

        if (!isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }

        const result = await db.query(
            `SELECT thread_id, channel_id, last_read_id, updated_at
             FROM bot_thread_cursors
             WHERE bot_id = $1`,
            [userId]
        );

        const cursors = result.rows.map((r: any) => ({
            threadId: r.thread_id.trim(),
            channelId: r.channel_id.trim(),
            lastReadId: r.last_read_id.trim(),
            updatedAt: r.updated_at,
        }));

        return reply.status(200).send(cursors);
    });

    // PUT /bots/@me/thread-cursors/:threadId → 200 { threadId, channelId, lastReadId }
    app.put('/bots/@me/thread-cursors/:threadId', {
        schema: {
            body: {
                type: 'object',
                required: ['lastReadId'],
                properties: {
                    lastReadId: { type: 'string', minLength: 26, maxLength: 26 },
                },
            },
        },
    }, async (request, reply) => {
        const { threadId } = request.params as any;
        const userId = request.userId;
        const isBot = request.isBot;
        const { lastReadId } = request.body as any;
        const db = request.dbClient!;

        if (!isBot) {
            return reply.status(403).send({ error: 'This endpoint is for bots only' });
        }

        // Thread parent must be a top-level message
        const parent = await db.query(
            'SELECT channel_id FROM messages WHERE id = $1 AND thread_id IS NULL',
            [threadId]
        );
        if (parent.rows.length === 0) {
            return reply.status(404).send({ error: 'Thread parent not found' });
        }
        const channelId = parent.rows[0].channel_id.trim();

        // Verify bot has access to the thread's channel
        const access = await db.query(
            'SELECT 1 FROM bot_channel_access WHERE bot_id = $1 AND channel_id = $2',
            [userId, channelId]
        );
        if (access.rows.length === 0) {
            return reply.status(403).send({ error: 'Bot does not have access to this channel' });
        }

        await db.query(
            `INSERT INTO bot_thread_cursors (bot_id, thread_id, channel_id, last_read_id, updated_at)
             VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (bot_id, thread_id) DO UPDATE
                SET last_read_id = $4, updated_at = NOW()`,
            [userId, threadId, channelId, lastReadId]
        );

        return reply.status(200).send({
            threadId: threadId.trim(),
            channelId,
            lastReadId: lastReadId.trim(),
        });
    });
}
