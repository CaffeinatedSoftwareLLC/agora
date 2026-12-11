import { FastifyInstance } from 'fastify';
import { Server } from 'socket.io';
import { verifyToken, sessionEndsAt, sessionHardExpiry, sessionLimitError } from './auth/tokens';
import { isTokenBlacklisted } from './auth/token-blacklist';
import { parseBotToken, verifyBotSecret } from './auth/bot-tokens';
import { checkTokenUse, clientName, CLIENT_HEADER, TOKEN_BINDING_COLUMNS } from './auth/token-binding';
import { config } from './config';
import { originAllowed, sessionTokenFromHeaders } from './auth/session-cookie';
import { socketAccountError, visibleChannels, gatewayAccessRevision, revalidateHumanSessions } from './lib/gateway-access';
import { canViewChannel } from './lib/channel-access';
import { installGatewayGate, readGatewayAccess } from './lib/gateway-gate';
import { agentPresence, type AgentPresencePayload } from './lib/agent-presence';
import { attachTerminal, cleanToolName, endTerminal, heartbeatTerminals, reattachTerminal, sweepStaleTerminals, terminalActivity, terminalGraceMs, terminalListening, HEARTBEAT_MS } from './lib/terminal-sessions';
import type { Notice } from './lib/agent-runs';
import { hopLimitOf } from './lib/agent-budget-notice';
import { checkProvenance, recordRefusal, type ProvenanceCredential } from './lib/boxes/provenance';
import { ShellHub, isShellHandshake, setShellHub, shellConnection, shellHandshake } from './lib/boxes/shell-hub';
import { Bucket, LiveHub, isLiveHandshake, liveConnection, liveHandshake, setLiveHub } from './lib/boxes/live-hub';
import { bookLiveReport } from './lib/agent-usage';
import { liveHold } from './lib/person-budget';

/** How often open human sockets are re-checked against revocation and account state. */
const SESSION_SWEEP_MS = 5 * 60 * 1000;

// In-memory presence: userId → Set of socket IDs (supports multiple tabs/devices)
export const onlineUsers = new Map<string, Set<string>>();

export async function setupGateway(app: FastifyInstance): Promise<Server> {
    const io = new Server(app.server, {
        transports: ['websocket'],
        cors: { origin: config.corsOrigin ?? false },
    });

    installGatewayGate(io);
    const jwtSecret = app.jwtSecret;
    const db = app.db;

    // Revocation is pushed to sockets when it happens (gatewayAccessChanged); this
    // sweep is the backstop for anything that changed without going through a request
    // here (another API process, a direct DB edit, a Redis blacklist entry).
    const sweep = setInterval(() => {
        void readGatewayAccess(io, () => revalidateHumanSessions(io, db)).catch(() => {});
    }, SESSION_SWEEP_MS);
    sweep.unref();
    app.addHook('onClose', async () => { clearInterval(sweep); });

    // Terminal sessions (src/lib/terminal-sessions.ts): a bot whose last presence socket left
    // keeps its terminal sessions through a grace period; the heartbeat keeps this process's
    // bots fresh, and the sweep ends rows nobody heartbeats.
    const emitNotices = (notices: Notice[]) => {
        for (const n of notices) io.to(`channel:${n.channelId}`).emit(n.eventName ?? 'Message', n.event);
    };
    // The terminal in a box (src/lib/boxes/shell-hub.ts): its two kinds of socket meet there
    const shell = new ShellHub(db, emitNotices);
    setShellHub(shell);
    void shell.start().catch(() => {});
    app.addHook('onClose', async () => { await shell.stop().catch(() => {}); setShellHub(null); });
    // Live terminals (src/lib/boxes/live-hub.ts): the agent's own interactive CLI, watched from the web
    const live = new LiveHub(db, emitNotices, {
        emitToBot: (botId, event, payload) => { io.to(`user:${botId}`).emit(event, payload); },
        // Each token report of a live CLI goes to the usage ledger, priced when it can be (lib/agent-usage.ts)
        // booked to the box's owner, the one person who sees that terminal (lib/person-budget.ts)
        usageHook: u => bookLiveReport(db, u.sessionId, u.tokens, u, u.ownerId),
        deliveryHold: s => liveHold(db, s.sessionId, s.ownerId, s.countsTokens),
    });
    setLiveHub(live);
    void live.start().catch(err => { console.error(`[agora] ${(err as Error).message}`); });
    app.addHook('onClose', async () => { await live.stop().catch(() => {}); setLiveHub(null); });
    const graceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const terminalBeat = setInterval(() => {
        void heartbeatTerminals(db, agentPresence.bots())
            .then(() => sweepStaleTerminals(db)).then(emitNotices).catch(() => {});
    }, HEARTBEAT_MS);
    terminalBeat.unref();
    app.addHook('onClose', async () => {
        clearInterval(terminalBeat);
        for (const t of graceTimers.values()) clearTimeout(t);
        graceTimers.clear();
    });

    // Initialization gate — reject connections before instance is set up
    io.use(async (_socket, next) => {
        try {
            const result = await db.query(
                "SELECT value FROM instance_config WHERE key = 'setup_complete'"
            );
            if (result.rows.length === 0 || result.rows[0].value !== 'true') {
                return next(new Error('instance_not_initialized'));
            }
            next();
        } catch {
            next(new Error('instance_not_initialized'));
        }
    });

    // The box provenance rule (docs/agent-boxes.md §4.1) on the handshake: the edge's headers are
    // on the upgrade request. Returns the refusal code, after recording it (audit, owner notice).
    const provenanceRefused = async (headers: Record<string, string | string[] | undefined>, cred: ProvenanceCredential): Promise<string | null> => {
        const verdict = checkProvenance(headers, cred);
        if (!verdict) return null;
        const client = await db.connect();
        let notices: Notice[] = [];
        try {
            await client.query('BEGIN');
            notices = await recordRefusal(client, cred, verdict, { method: 'GET', route: 'socket.io' });
            await client.query('COMMIT');
        } catch {
            await client.query('ROLLBACK').catch(() => {});
            notices = [];
        } finally {
            client.release();
        }
        emitNotices(notices);
        return verdict.code;
    };
    const intOrNull = (v: unknown) => v === null || v === undefined ? null : Number(v);

    // Auth middleware — verify JWT or bot token from handshake
    io.use(async (socket, next) => {
        socket.data.accessRevision = gatewayAccessRevision(io);
        // A terminal socket (browser or box host) has its own handshake, decided on auth.type alone
        if (isShellHandshake(socket.handshake.auth)) return shellHandshake({ db, jwtSecret, hub: shell, provenanceRefused }, socket, next);
        if (isLiveHandshake(socket.handshake.auth)) return liveHandshake({ db, jwtSecret, hub: live, provenanceRefused }, socket, next);
        const type = socket.handshake.auth?.type;
        let token = socket.handshake.auth?.token;
        let fromCookie = false;

        // Browsers authenticate with the httpOnly session cookie instead of a token in
        // the handshake. Socket.IO's CORS setting does not cover the websocket transport,
        // so the handshake's Origin is checked here (cross-site WebSocket hijacking).
        if ((typeof token !== 'string' || !token) && type !== 'bot') {
            token = sessionTokenFromHeaders(socket.handshake.headers);
            fromCookie = !!token;
            if (token && !originAllowed(socket.handshake.headers)) {
                return next(new Error('Origin not allowed'));
            }
        }

        if (typeof token !== 'string' || !token) {
            return next(new Error('Authentication required'));
        }

        // Bot auth path
        if (type === 'bot') {
            try {
                const parsed = parseBotToken(token);
                if (!parsed) {
                    return next(new Error('Malformed bot token'));
                }

                const tokenRow = await db.query(
                    `SELECT t.id, t.bot_id, t.secret_hash, t.purpose, u.server_id, ${TOKEN_BINDING_COLUMNS},
                            t.box_id, t.box_generation, xb.generation AS box_current_generation
                     FROM bot_tokens t JOIN users u ON u.id = t.bot_id
                     LEFT JOIN agent_boxes xb ON xb.id = t.box_id
                     WHERE t.id = $1 AND t.revoked_at IS NULL`,
                    [parsed.tokenId]
                );
                if (!tokenRow.rows[0]) {
                    return next(new Error('Invalid bot token'));
                }

                const valid = await verifyBotSecret(parsed.secret, tokenRow.rows[0].secret_hash);
                if (!valid) {
                    return next(new Error('Invalid bot token'));
                }

                const botId = tokenRow.rows[0].bot_id.trim();
                const t = tokenRow.rows[0];
                const refused = await provenanceRefused(socket.handshake.headers, {
                    kind: 'bot', id: botId, serverId: t.server_id?.trim() || null, boxId: t.box_id?.trim() || null,
                    generation: intOrNull(t.box_generation), currentGeneration: intOrNull(t.box_current_generation),
                });
                if (refused) return next(new Error(refused));
                const error = await socketAccountError(db, botId, true);
                if (error) return next(new Error(error));

                // A token bound to another agent's client is refused (#39); records the use either way
                const use = await checkTokenUse(db, {
                    tokenId: parsed.tokenId,
                    botId,
                    serverId: tokenRow.rows[0].server_id?.trim() || null,
                    row: tokenRow.rows[0],
                    client: clientName(socket.handshake.auth?.client ?? socket.handshake.headers[CLIENT_HEADER]),
                    ip: socket.handshake.address || null,
                    userAgent: socket.handshake.headers['user-agent'] ?? null,
                });
                if (!use.ok) return next(new Error(use.message));
                socket.data.userId = botId;
                socket.data.isBot = true;
                socket.data.botTokenId = parsed.tokenId;
                socket.data.botTokenPurpose = tokenRow.rows[0].purpose ?? null;
                (socket as any).userId = botId;
                (socket as any).isBot = true;


                return next();
            } catch {
                return next(new Error('Invalid bot token'));
            }
        }

        // Human JWT auth path
        try {
            const payload = verifyToken(token, jwtSecret);
            (socket as any).userId = payload.userId;
            socket.data.userId = payload.userId;
            socket.data.isBot = false;
            socket.data.tokenVersion = payload.tokenVersion ?? 0;
            socket.data.jti = payload.jti;
            socket.data.tokenExpiresAt = payload.exp * 1000;
            socket.data.cookieSession = fromCookie;
            if (fromCookie) {
                // The handshake is not activity: it never renews the session, it only
                // checks it. The socket ends when the cookie would, see 'connection'.
                if (sessionLimitError(payload)) return next(new Error('token_expired'));
                socket.data.tokenExpiresAt = sessionEndsAt(payload);
                socket.data.sessionHardExpiresAt = sessionHardExpiry(payload) * 1000;
            }

            // Check token blacklist (logout revocation)
            if (payload.jti && await isTokenBlacklisted(payload.jti)) {
                return next(new Error('Token revoked'));
            }

            // A person's login never works through a box's edge
            const refused = await provenanceRefused(socket.handshake.headers, {
                kind: 'user', id: payload.userId, serverId: null, boxId: null, generation: null, currentGeneration: null,
            });
            if (refused) return next(new Error(refused));

            // Check account_status using pool directly (no per-request transaction in WS)
            const result = await db.query(
                'SELECT account_status, token_version FROM users WHERE id = $1',
                [payload.userId]
            );
            if (result.rows.length === 0) {
                return next(new Error('Invalid token'));
            }
            if (socket.data.tokenVersion !== result.rows[0].token_version) return next(new Error('Token revoked'));
            const status = result.rows[0].account_status;
            if (status === 'pending') {
                return next(new Error('account_pending'));
            }
            if (status === 'suspended') {
                return next(new Error('account_suspended'));
            }
            next();
        } catch (err: any) {
            if (err.message === 'account_pending' || err.message === 'account_suspended') {
                return next(err);
            }
            next(new Error('Invalid token'));
        }
    });

    io.on('connection', (socket) => {
        if (socket.data.shell || socket.data.shellHost) { shellConnection(shell, socket); return; }
        if (socket.data.liveView || socket.data.livePreview || socket.data.liveHost) { liveConnection(live, socket); return; }
        // A live terminal's Channel (registered before anything is awaited: agora-mcp says hello the moment it connects)
        if ((socket as any).isBot && socket.handshake.auth?.mode === 'channel') {
            const botId = String((socket as any).userId).trim();
            // What this session's agora-mcp says, rate limited per socket: one hello per connection, and an ack per push
            const liveBucket = new Bucket(10, 40);
            socket.on('LiveHello', (d: { sessionId?: unknown }) => { if (liveBucket.take()) live.liveChannelUp(botId, d?.sessionId, socket.id); });
            socket.on('LiveAck', (d: { sessionId?: unknown; messageId?: unknown }) => { if (liveBucket.take()) void live.ack(botId, d?.sessionId, d?.messageId).catch(() => {}); });
            socket.on('disconnect', () => live.liveChannelDown(socket.id));
        }
        void readGatewayAccess(io, async () => {
        const userId = (socket as any).userId;
        if (!socket.data.isBot) {
            const remaining = socket.data.tokenExpiresAt - Date.now();
            // A cookie session within seconds of its end is treated as ended, so a
            // reconnect right at the deadline can't spin
            const floor = socket.data.cookieSession ? 5_000 : 0;
            if (!Number.isFinite(remaining) || remaining <= floor) {
                socket.emit('error', { code: 'token_expired' });
                socket.disconnect(true);
                return;
            }
            const expiry = setTimeout(() => {
                // A cookie session may have been renewed over HTTP since this socket
                // connected, and the socket can't see the new cookie. Ask the client to
                // reconnect: the handshake reads the current cookie, and fails if the
                // session really is over. At the 30-day cap there is nothing to renew.
                const renewable = socket.data.cookieSession && socket.data.tokenExpiresAt < socket.data.sessionHardExpiresAt;
                socket.emit('error', { code: renewable ? 'session_renew' : 'token_expired' });
                socket.disconnect(true);
            }, Math.min(remaining, 2_147_483_647));
            expiry.unref();
            socket.once('disconnect', () => clearTimeout(expiry));
        }

        // === BOT BRANCH — early return, skip human hydration ===
        if ((socket as any).isBot) {
            try {
                // Join user:{id} room (for MessageMention delivery)
                socket.join(`user:${userId.trim()}`);

                // Join channel rooms from bot_channel_access
                const channels = await db.query(
                    'SELECT channel_id FROM bot_channel_access WHERE bot_id = $1',
                    [userId]
                );
                if (!socket.connected || socket.data.accessRevision !== gatewayAccessRevision(io)) {
                    socket.disconnect(true);
                    return;
                }
                for (const row of channels.rows) {
                    socket.join(`channel:${row.channel_id.trim()}`);
                }

                const channelIds: string[] = channels.rows.map((r: any) => r.channel_id.trim());

                // Emit simplified BotReady (not human Ready)
                socket.emit('BotReady', {
                    botId: userId.trim(),
                    channels: channelIds,
                });

                // Bring-your-own-session presence (src/lib/agent-presence.ts): agora-mcp says
                // whether it is the Claude Code Channel or the plain MCP server.
                // Not for a box's own token: the CLI in a box is a hosted (or live) session that Agora started, and
                // its agora-mcp is that session's Channel (handled above). Giving it a terminal session as well put a
                // second, empty session beside every live one.
                const mode = socket.handshake.auth?.mode;
                if ((mode === 'channel' || mode === 'mcp') && socket.data.botTokenPurpose !== 'box') {
                    const botId = userId.trim();
                    const name = await db.query('SELECT username FROM users WHERE id = $1', [botId]);
                    if (!socket.connected) return;
                    const broadcast = (events: AgentPresencePayload[]) => {
                        for (const e of events) socket.to(`channel:${e.channelId}`).emit('AgentPresence', e);
                    };
                    broadcast(agentPresence.connect(botId, name.rows[0]?.username ?? '', socket.id, mode, channelIds));
                    // The SessionEnd hook may have ended the terminal session while this socket
                    // stayed up (/clear keeps agora-mcp running): listening or working again
                    // starts a fresh one. Chained, so an Activity update lands on the new row.
                    let terminalQueue: Promise<unknown> = Promise.resolve();
                    // Read when the queued write runs, so it is the bot's state in this process then
                    const isListening = () => agentPresence.status(botId).status === 'listening';
                    const reopen = () => {
                        terminalQueue = terminalQueue.then(async () => {
                            if (!socket.connected) return;
                            const reopened = await reattachTerminal(db, botId, channelIds, mode, isListening(), socket.data.botTokenId ?? null);
                            if (!reopened) return;
                            emitNotices(reopened.notices);
                            if (socket.connected && reopened.attached.length > 0) socket.emit('TerminalSession', { sessions: reopened.attached });
                        }).catch(() => {});
                        return terminalQueue;
                    };
                    // Listening or not, kept on the terminal sessions (#230): a session that is
                    // neither listening nor working is idle, and its chip and nudges say so
                    const syncListening = () => {
                        terminalQueue = terminalQueue
                            .then(() => terminalListening(db, botId, isListening()))
                            .catch(() => {});
                    };
                    socket.on('Listening', (data: { listening?: unknown }) => {
                        if (typeof data?.listening !== 'boolean') return;
                        broadcast(agentPresence.setListening(botId, socket.id, data.listening));
                        if (data.listening) void reopen();
                        syncListening();
                    });
                    // Terminal session (#112): back from a short drop, or new
                    const pending = graceTimers.get(botId);
                    if (pending) { clearTimeout(pending); graceTimers.delete(botId); }
                    socket.on('disconnect', () => {
                        const changed = agentPresence.disconnect(botId, socket.id);
                        broadcast(changed);
                        // A listening socket left while another stays: the bot may not be listening any more
                        if (changed.length > 0 && agentPresence.status(botId).status !== 'offline') syncListening();
                        if (agentPresence.status(botId).status !== 'offline' || graceTimers.has(botId)) return;
                        const timer = setTimeout(() => {
                            graceTimers.delete(botId);
                            if (agentPresence.status(botId).status !== 'offline') return;
                            void endTerminal(db, botId).then(emitNotices).catch(() => {});
                        }, terminalGraceMs());
                        timer.unref();
                        graceTimers.set(botId, timer);
                    });
                    // agora-mcp: working (calling tools) or idle, the tool calls it saw and the last tool
                    socket.on('Activity', (data: { working?: unknown; toolCalls?: unknown; lastTool?: unknown }) => {
                        if (typeof data?.working !== 'boolean') return;
                        const calls = Number.isSafeInteger(data.toolCalls) && (data.toolCalls as number) >= 0 ? data.toolCalls as number : null;
                        const lastTool = cleanToolName(data.lastTool);
                        const ready = data.working ? reopen() : terminalQueue;
                        // In the queue, so a Listening update that came later lands after this one
                        terminalQueue = ready.then(() => terminalActivity(db, botId, data.working as boolean, calls, lastTool)).then(emitNotices).catch(() => {});
                    });
                    // Chat keeps working if this fails; the agent just shows no terminal session
                    terminalQueue = terminalQueue.then(async () => {
                        const { attached, notices } = await attachTerminal(db, botId, channelIds, mode, isListening(), socket.data.botTokenId ?? null);
                        emitNotices(notices);
                        if (socket.connected) socket.emit('TerminalSession', { sessions: attached });
                    }).catch(() => { /* presence still works */ });
                    await terminalQueue;
                }
            } catch {
                socket.disconnect();
            }
            return;  // CRITICAL: skip human hydration below
        }

        // === HUMAN PATH — existing code unchanged ===
        try {
            // Join user-specific room for targeted events (e.g. ServerJoin)
            socket.join(`user:${userId.trim()}`);

            // Fetch user info
            const userResult = await db.query(
                'SELECT id, username FROM users WHERE id = $1',
                [userId]
            );

            if (userResult.rows.length === 0) {
                socket.disconnect();
                return;
            }

            const user = userResult.rows[0];

            // Fetch user's servers
            const serversResult = await db.query(
                `SELECT s.id, s.name, s.owner_id
                 FROM servers s
                 JOIN server_members sm ON sm.server_id = s.id
                 WHERE sm.user_id = $1`,
                [userId]
            );

            const serverIds = serversResult.rows.map((s: any) => s.id);

            // Fetch server channels
            let channels: any[] = [];
            if (serverIds.length > 0) {
                const channelsResult = await db.query(
                    `SELECT id, name, channel_type, server_id, max_bot_hops, max_thread_bot_hops
                     FROM channels
                     WHERE server_id = ANY($1)`,
                    [serverIds]
                );
                channels = await visibleChannels(db, channelsResult.rows, userId);
            }

            // Fetch unread state for all user's channels
            const unreadResult = await db.query(
                `SELECT cu.channel_id, cu.last_read_id, cu.mention_count
                 FROM channel_unreads cu
                 WHERE cu.user_id = $1`,
                [userId]
            );

            // Collect co-member user IDs (users in the same servers) for online filtering
            let coMemberIds: Set<string> = new Set();
            if (serverIds.length > 0) {
                const coMembersResult = await db.query(
                    `SELECT DISTINCT user_id FROM server_members WHERE server_id = ANY($1)`,
                    [serverIds]
                );
                for (const row of coMembersResult.rows) {
                    coMemberIds.add(row.user_id.trim());
                }
            }

            if (!socket.connected || socket.data.accessRevision !== gatewayAccessRevision(io)) {
                socket.disconnect(true);
                return;
            }

            // Join only authorized channel rooms
            const channelRoomIds = channels.map((c: any) => c.id.trim());
            for (const ch of channels) {
                socket.join(`channel:${ch.id.trim()}`);
            }

            // Store channel rooms on socket for disconnect cleanup
            (socket as any).channelRooms = channelRoomIds;
            (socket as any).trimmedUserId = userId.trim();

            // Filter online users to only those in shared servers
            const onlineUserIds = Array.from(onlineUsers.keys()).filter(
                (uid) => coMemberIds.has(uid)
            );

            // Emit Ready
            socket.emit('Ready', {
                user: {
                    id: user.id.trim(),
                    username: user.username,
                },
                servers: serversResult.rows.map((s: any) => ({
                    id: s.id.trim(),
                    name: s.name,
                    ownerId: s.owner_id.trim(),
                })),
                channels: channels.map((c: any) => ({
                    id: c.id.trim(),
                    name: c.name,
                    channelType: c.channel_type,
                    serverId: c.server_id ? c.server_id.trim() : null,
                    // Loop guard limits, shown in the channel header (0 = off)
                    maxBotHops: hopLimitOf(c.max_bot_hops),
                    maxThreadBotHops: hopLimitOf(c.max_thread_bot_hops),
                })),
                unreads: unreadResult.rows.filter((r: any) => channelRoomIds.includes(r.channel_id.trim())).map((r: any) => ({
                    channelId: r.channel_id.trim(),
                    lastReadId: r.last_read_id ? r.last_read_id.trim() : null,
                    mentionCount: r.mention_count,
                })),
                onlineUserIds,
                agentPresence: agentPresence.inChannels(channelRoomIds),
            });

            // --- Presence: track this connection ---
            const trimmedUserId = userId.trim();
            const wasOnline = onlineUsers.has(trimmedUserId);
            const sockets = onlineUsers.get(trimmedUserId) || new Set<string>();
            sockets.add(socket.id);
            onlineUsers.set(trimmedUserId, sockets);

            if (!wasOnline && channelRoomIds.length > 0) {
                // One broadcast across all channel rooms: Socket.IO sends it once per socket,
                // however many of those rooms a co-member shares (#239)
                socket.to(channelRoomIds.map(roomId => `channel:${roomId}`)).emit('PresenceUpdate', {
                    userId: trimmedUserId,
                    status: 'online',
                });
            }

            // --- Typing handler ---
            socket.on('Typing', async (data: { channelId: string }) => {
                if (!data || typeof data.channelId !== 'string') return;
                const channelId = data.channelId.trim();
                if (!socket.rooms.has(`channel:${channelId}`)) return;
                try {
                    if (!(await canViewChannel(db, channelId, userId, false)).allowed || !socket.connected) return;
                } catch { return; }
                socket.to(`channel:${channelId}`).emit('Typing', {
                    channelId,
                    userId: trimmedUserId,
                    username: user.username,
                });
            });

            // --- Disconnect handler ---
            socket.on('disconnect', () => {
                try {
                    const sockets = onlineUsers.get(trimmedUserId);
                    if (sockets) {
                        sockets.delete(socket.id);
                        if (sockets.size === 0) {
                            onlineUsers.delete(trimmedUserId);
                            // Broadcast PresenceUpdate 'offline' once across all their channel rooms
                            const rooms = (socket as any).channelRooms as string[] | undefined;
                            if (rooms?.length) {
                                socket.to(rooms.map(roomId => `channel:${roomId}`)).emit('PresenceUpdate', {
                                    userId: trimmedUserId,
                                    status: 'offline',
                                });
                            }
                        }
                    }
                } catch {
                    // Presence is best-effort — don't crash on disconnect cleanup
                }
            });

        } catch {
            socket.disconnect();
        }
    }); });

    return io;
}
