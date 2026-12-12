import Fastify, { type FastifyHttpOptions, type FastifyRequest } from 'fastify';
import type { Server } from 'node:http';
import { Pool } from 'pg';
import rateLimit from '@fastify/rate-limit';
import multipart from '@fastify/multipart';
import { config } from './config';
import { instanceRoutes } from './routes/instance';
import { authRoutes } from './routes/auth';
import { passkeyRoutes } from './routes/passkeys';
import { serverRoutes } from './routes/servers';
import { channelRoutes } from './routes/channels';
import { messageRoutes } from './routes/messages';
import { unreadRoutes } from './routes/unreads';
import { adminRoutes } from './routes/admin';
import { problemReportRoutes } from './routes/problem-report';
import { termsWatchRoutes } from './routes/terms-watch';
import { modelPriceRoutes } from './routes/model-prices';
import { budgetRoutes } from './routes/budgets';
import { userRoutes } from './routes/users';
import { fileRoutes } from './routes/files';
import { botRoutes } from './routes/bots';
import { botAttentionRoutes } from './routes/bot-attention';
import { agentInviteRoutes } from './routes/agent-invites';
import { directorRoutes } from './routes/directors';
import { threadRoutes } from './routes/threads';
import { aiConfigRoutes } from './routes/ai-config';
import { aiProviderRoutes } from './routes/ai-providers';
import { aiDecisionRoutes } from './routes/ai-decisions';
import { modelAgentRoutes } from './routes/model-agents';
import { fileTagRoutes } from './routes/file-tags';
import { runtimeRoutes } from './routes/runtime';
import { roleRoutes } from './routes/roles';
import { agentHostRoutes } from './routes/agent-hosts';
import { fileReservationRoutes } from './routes/file-reservations';
import { handoffRoutes } from './routes/handoffs';
import { agentCommandRoutes } from './routes/agent-commands';
import { workspaceReviewRoutes } from './routes/workspace-review';
import { sessionCommandRoutes } from './routes/session-commands';
import { agentToolRequestRoutes } from './routes/agent-tool-requests';
import { permissionRelayRoutes } from './routes/permission-relays';
import { channelProjectRoutes } from './routes/channel-projects';
import { taskBoardRoutes } from './routes/task-board';
import { githubIssueRoutes } from './routes/github-issues';
import { githubAutomationRoutes } from './routes/github-automation';
import { subtaskRoutes } from './routes/subtasks';
import { receiptRoutes } from './routes/receipts';
import { artifactRoutes } from './routes/artifacts';
import { browserPreviewRoutes } from './routes/browser-previews';
import { voiceRoutes } from './routes/voice';
import { accountDeletionRoutes } from './routes/account-deletion';
import { accountPasswordRoutes } from './routes/account-password';
import { notificationRoutes } from './routes/notifications';
import { boxRoutes } from './routes/boxes';
import { boxHostRoutes } from './routes/box-hosts';
import { boxTerminalRoutes } from './routes/box-terminal';
import { liveTerminalRoutes } from './routes/live-terminal';
import { startNotificationListener } from './lib/notifications';
import { startAssistantHandler } from './ai/assistant-handler';
import { startModelAgentHandler } from './ai/model-agent-handler';
import { internalBus } from './ai/internal-bus';
import { requireAuth } from './auth/middleware';
import { isInstanceInitialized } from './instance/check-initialized';
import { setupGateway } from './gateway';
import { startEventBridge } from './lib/event-bridge';
import { getRedis } from './auth/token-blacklist';
import { storage } from './lib/storage';
import { readGatewayAccess, writeGatewayAccess } from './lib/gateway-gate';
import { changesGatewayAccess, refreshGatewayAccess, invalidateGatewayAccess, visibleChannels } from './lib/gateway-access';
import { LoginLimiter, type LoginLimits } from './auth/login-limit';
import { DB_CONNECT_TIMEOUT_MS, RequestClient, enterRequestDbScope, leaveRequestDbScope } from './db/request-timeouts';
import { installDependencyErrorHandler, isServiceUnavailable } from './lib/service-unavailable';

export async function buildApp(opts?: {
    logger?: boolean;
    jwtSecret?: string;
    dbUrl?: string;
    rateLimit?: boolean;
    loginLimits?: LoginLimits;
}) {
    // Typed as plain HTTP options: with a union-typed trustProxy, Fastify's overloads would otherwise infer an HTTP/2 server
    const fastifyOptions: FastifyHttpOptions<Server> = { logger: opts?.logger ?? false, trustProxy: config.trustProxy };
    const app = Fastify(fastifyOptions);

    const db = new Pool({
        connectionString: opts?.dbUrl ?? process.env.DATABASE_URL,
        connectionTimeoutMillis: DB_CONNECT_TIMEOUT_MS,
        Client: RequestClient,
    });
    db.on('error', err => app.log.warn({ err }, 'Idle database connection failed'));
    installDependencyErrorHandler(app);
    app.addHook('onRequest', (_request, _reply, done) => enterRequestDbScope(done));

    const jwtSecret = opts?.jwtSecret ?? process.env.JWT_SECRET ?? 'dev-secret-do-not-use-in-prod';

    // Decorate app so routes can access db pool and jwtSecret
    (app as any).decorate('db', db);
    (app as any).decorate('jwtSecret', jwtSecret);
    // Login attempt limits live in Redis; off when rate limiting is off (most tests)
    (app as any).decorate('loginLimiter',
        opts?.rateLimit === false && !opts?.loginLimits ? null : new LoginLimiter(opts?.loginLimits));

    // Health endpoint (no auth required)
    app.get('/health', async () => {
        await db.query('SELECT 1');
        return { status: 'ok' };
    });

    // Rate limiting (disabled in test mode)
    if (opts?.rateLimit !== false) {
        await app.register(rateLimit, { global: false });
    }

    // Multipart file upload support
    await app.register(multipart, {
        limits: { files: 1 },
    });

    // ─── Per-request DB client lifecycle (RLS enforcement) ───
    app.addHook('onRequest', async (request) => {
        const client = await db.connect();
        try {
            await client.query('BEGIN'); // RequestClient also sets the transaction-local statement timeout.
            request.dbClient = client;
        } catch (err) {
            client.release(err instanceof Error ? err : true);
            throw err;
        }
    });

    // Initialization gate — block everything except bootstrap routes when not initialized
    app.addHook('preHandler', async (request, reply) => {
        const url = request.url.split('?')[0];
        if (url === '/health' || url.startsWith('/instance/') || url.startsWith('/webhooks/')) {
            return;
        }
        const ready = await isInstanceInitialized(app.db);
        if (!ready) {
            return reply.status(503).send({ error: 'instance_not_initialized' });
        }
    });

    // Auth middleware for all routes except /auth/*, /instance/*, and /health
    app.addHook('preHandler', async (request, reply) => {
        const url = request.url.split('?')[0];
        if (url === '/agent-invites/redeem' || url === '/health' || url.startsWith('/auth/') || url.startsWith('/instance/') || url.startsWith('/webhooks/')) {
            return;
        }
        await requireAuth(request, reply);
        // A refusal was sent: end the chain here. An async hook that sent a reply must return
        // it, or Fastify runs the next hooks and the handler, whose own reply can replace it.
        if (reply.sent) return reply;
        // Enrich request logger with authenticated user context if not already done by requireAuth
        if (request.userId && !request.rlsApplied) {
            request.log = request.log.child({ userId: request.userId, requestId: request.id });
        }
    });

    // Idempotency check for bot requests — uses SET NX to claim the key
    // atomically, preventing duplicate messages from concurrent retries.
    app.addHook('preHandler', async (request, reply) => {
        if (!request.isBot) return;

        const key = request.headers['idempotency-key'] as string | undefined;
        if (!key) return;

        const channelId = (request.params as any)?.id || '_';
        const cacheKey = `idempotent:${request.userId}:${request.method}:${request.routeOptions.url}:${channelId}:${key}`;

        try {
            const redis = getRedis();
            const cached = await redis.get(cacheKey);
            if (cached) {
                const parsed = JSON.parse(cached);
                if (parsed.inflight) {
                    // Another request is currently processing this key
                    return reply.code(409).send({ error: 'Duplicate request in flight' });
                }
                const { status, body } = parsed;
                return reply.code(status).send(body);
            }

            // Atomically claim the key with a short TTL in-flight marker.
            // NX ensures only one concurrent request wins the race.
            const claimed = await redis.set(cacheKey, JSON.stringify({ inflight: true }), 'EX', 30, 'NX');
            if (!claimed) {
                // Another request claimed between our GET and SET — treat as in-flight
                return reply.code(409).send({ error: 'Duplicate request in flight' });
            }
        } catch {
            // Redis failure is non-fatal — proceed without idempotency
        }

        request.idempotencyKey = cacheKey;
    });

    // RLS context: safety net if a route set userId without going through requireAuth
    app.addHook('preHandler', async (request) => {
        const client = request.dbClient;
        const userId = request.userId;
        if (client && userId && !request.rlsApplied) {
            request.rlsApplied = true;
            await client.query('SET LOCAL ROLE app_user');
            await client.query(
                `SELECT set_config('app.current_user_id', $1, true)`,
                [userId]
            );
        }
    });

    /**
     * Commit the request's transaction and give the client back to the pool.
     * Returns false (after rolling back) if the COMMIT fails, e.g. a deferred
     * constraint that is only checked at commit.
     */
    async function commitRequest(request: FastifyRequest): Promise<boolean> {
        const client = request.dbClient;
        if (!client) return request.txCommitted === true;
        request.dbClient = null;
        try {
            await client.query('COMMIT');
            request.txCommitted = true;
        } catch (err) {
            request.txCommitted = false;
            request.txFailure = err;
            request.log.error({ err }, 'COMMIT failed; request rolled back');
            await client.query('ROLLBACK').catch(() => {});
        }
        client.release(request.txCommitted ? undefined : true);
        return request.txCommitted;
    }

    // Commit BEFORE the reply goes out, so a client that acts on the response at once
    // (uses a token it was just issued, reads back what it just wrote) finds the data.
    // A failed commit turns the reply into a 500 instead of a success that never happened.
    app.addHook('onSend', async (request, reply, payload) => {
        if (!request.dbClient) return payload;
        const accessChange = app.io && (request.gatewayAccessChanged || (
            reply.statusCode < 400 && request.userId
            && changesGatewayAccess(request.method, request.routeOptions.url ?? request.url)
        ));
        const committed = accessChange
            ? await writeGatewayAccess(app.io, async () => {
                if (!await commitRequest(request)) return false;
                for (const fn of request.beforeGatewayRefresh ?? []) fn();
                invalidateGatewayAccess(app.io);
                await refreshGatewayAccess(app.io, db);
                return true;
            })
            : await commitRequest(request);
        if (committed) return payload;

        request.pendingEvents = [];
        request.pendingDisconnects = [];
        request.pendingBlobRemovals = [];
        request.idempotencyResponseBody = undefined;
        const unavailable = isServiceUnavailable(request.txFailure);
        reply.code(unavailable ? 503 : 500);
        if (unavailable) reply.header('Retry-After', '5');
        reply.removeHeader('content-length');
        // A session cookie the handler set belongs to a change that did not happen
        reply.removeHeader('set-cookie');
        reply.header('content-type', 'application/json; charset=utf-8');
        return JSON.stringify({ error: unavailable ? 'service_unavailable' : 'commit_failed' });
    });

    // After the reply: flush pending socket events and finish idempotency bookkeeping.
    // Nothing here runs unless the transaction committed.
    app.addHook('onResponse', async (request) => {
        // A reply that bypassed onSend still has its client: commit it here
        const committed = await commitRequest(request);
        leaveRequestDbScope();
        const idempotencyKey = request.idempotencyKey;
        if (!committed) {
            if (idempotencyKey && request.txCommitted === false) {
                // Clear the in-flight marker so the client can retry
                try { await getRedis().del(idempotencyKey); } catch { /* non-fatal */ }
            }
            return;
        }

        // Emit socket events only after successful commit
        const pendingEvents = request.pendingEvents;
        const io = app.io;
        if (io && pendingEvents) {
            for (const evt of pendingEvents) {
                // For ServerJoin, join user's sockets to new channel rooms BEFORE emitting
                // so they don't miss early channel events
                if (evt.event === 'ServerJoin' && evt.data?.channels) {
                    try {
                        await readGatewayAccess(io, async () => {
                        const sockets = await io.in(evt.room).fetchSockets();
                        evt.data.channels = await visibleChannels(db, evt.data.channels, evt.room.slice('user:'.length));
                        for (const s of sockets) {
                            for (const ch of evt.data.channels) {
                                s.join(`channel:${ch.id}`);
                            }
                        }
                        io.to(evt.room).emit(evt.event, evt.data);
                        });
                        continue;
                    } catch { continue; /* Fail closed: do not send unfiltered channel metadata. */ }
                }

                // For _leaveRoom, eject sockets from a channel room (e.g. bot access revoked)
                if (evt.event === '_leaveRoom' && evt.data?.channelId) {
                    try {
                        const sockets = await io.in(evt.room).fetchSockets();
                        for (const s of sockets) {
                            s.leave(`channel:${evt.data.channelId}`);
                        }
                    } catch { /* best-effort room leave */ }
                    continue; // internal event, don't emit to clients
                }

                io.to(evt.room).emit(evt.event, evt.data);

                // Dispatch bot mentions (built-in assistant, model agents) via internal bus
                if (evt.event === 'MessageMention') {
                    const botId = evt.room.replace('user:', '');
                    internalBus.emit('assistantMention', {
                        channelId: evt.data.channelId,
                        messageId: evt.data.messageId,
                        ...(evt.data.threadId ? { threadId: evt.data.threadId } : {}),
                        content: evt.data.content,
                        author: evt.data.author,
                        botId,
                        timestamp: evt.data.timestamp,
                    });
                }
            }
        }

        // Work that must wait for the commit and must not delay the reply (e.g. telling a
        // push relay to forget a removed device). Failures are the task's own business.
        for (const task of request.afterCommit ?? []) {
            void task().catch(err => request.log.warn({ err }, 'After-commit task failed'));
        }

        // Force-disconnect suspended users only after successful commit
        // (best-effort — WS failures must not affect the committed suspension)
        const pendingDisconnects = request.pendingDisconnects;
        if (io && pendingDisconnects) {
            for (const targetId of pendingDisconnects) {
                try {
                    const sockets = await io.fetchSockets();
                    for (const s of sockets) {
                        if ((s as any).userId === targetId) {
                            s.emit('error', { code: 'account_suspended' });
                            s.disconnect(true);
                        }
                    }
                } catch { /* WS disconnect is best-effort */ }
            }
        }

        // Blobs of files the request soft-deleted (account deletion). Only after COMMIT, so a
        // rolled-back request never loses a file; a failure leaves an orphaned blob, not a broken row.
        for (const key of request.pendingBlobRemovals ?? []) {
            try { await storage.remove(key); } catch { /* best-effort, as in DELETE /files/:fileId */ }
        }

        // Idempotency: replace in-flight marker with terminal response,
        // or delete it if the request didn't produce a cacheable body.
        if (idempotencyKey) {
            try {
                if (request.idempotencyResponseBody) {
                    await getRedis().set(
                        idempotencyKey,
                        JSON.stringify({ status: 201, body: request.idempotencyResponseBody }),
                        'EX', 300  // 5 min TTL
                    );
                } else {
                    // Non-201 or missing body — clear the in-flight lock
                    // so the client can retry with the same key.
                    await getRedis().del(idempotencyKey);
                }
            } catch { /* Redis failure is non-fatal */ }
        }
    });

    // Rollback + release on error
    app.addHook('onError', async (request) => {
        const client = request.dbClient;
        if (client) {
            request.dbClient = null;
            await client.query('ROLLBACK').catch(() => {});
            client.release();
        }

        // Clear idempotency in-flight marker so the client can retry
        const idempotencyKey = request.idempotencyKey;
        if (idempotencyKey) {
            try { await getRedis().del(idempotencyKey); } catch { /* non-fatal */ }
        }
    });

    // Register route modules
    await app.register(instanceRoutes);
    await app.register(authRoutes);
    await app.register(passkeyRoutes);
    await app.register(serverRoutes);
    await app.register(channelRoutes);
    await app.register(messageRoutes);
    await app.register(unreadRoutes);
    await app.register(adminRoutes);
    await app.register(problemReportRoutes);
    await app.register(termsWatchRoutes);
    await app.register(modelPriceRoutes);
    await app.register(budgetRoutes);
    await app.register(userRoutes);
    await app.register(accountDeletionRoutes);
    await app.register(accountPasswordRoutes);
    await app.register(fileRoutes);
    await app.register(botRoutes);
    await app.register(botAttentionRoutes);
    await app.register(agentInviteRoutes);
    await app.register(directorRoutes);
    await app.register(threadRoutes);
    await app.register(aiConfigRoutes);
    await app.register(aiProviderRoutes);
    await app.register(aiDecisionRoutes);
    await app.register(modelAgentRoutes);
    await app.register(fileTagRoutes);
    await app.register(runtimeRoutes);
    await app.register(roleRoutes);
    await app.register(agentHostRoutes);
    await app.register(agentCommandRoutes);
    await app.register(workspaceReviewRoutes);
    await app.register(sessionCommandRoutes);
    await app.register(fileReservationRoutes);
    await app.register(handoffRoutes);
    await app.register(agentToolRequestRoutes);
    await app.register(permissionRelayRoutes);
    await app.register(channelProjectRoutes);
    await app.register(taskBoardRoutes);
    await app.register(githubIssueRoutes);
    await app.register(githubAutomationRoutes);
    await app.register(subtaskRoutes);
    await app.register(receiptRoutes);
    await app.register(artifactRoutes);
    await app.register(browserPreviewRoutes);
    await app.register(voiceRoutes);
    await app.register(notificationRoutes);
    // Agent boxes (docs/agent-boxes.md): owner API and the box host's login routes
    await app.register(boxRoutes);
    await app.register(boxHostRoutes);
    await app.register(boxTerminalRoutes);
    await app.register(liveTerminalRoutes);

    // Setup WebSocket gateway (Socket.IO)
    const io = await setupGateway(app);
    app.decorate('io', io);

    // Start built-in AI assistant handler
    startAssistantHandler(db, io, app.log);
    // Model agents: other bots that answer mentions with their own model and tools
    startModelAgentHandler(app, db, app.log);

    // Forward events published by other services (cap-gateway) to Socket.IO clients
    const stopEventBridge = startEventBridge(io, config.redisUrl, app.log, async () => {
        await writeGatewayAccess(io, async () => {
            invalidateGatewayAccess(io);
            await refreshGatewayAccess(io, db);
        });
    });
    app.addHook('onClose', async () => { await stopEventBridge(); });

    // Committed notifications reach the recipient's sockets (src/lib/notifications.ts)
    const stopNotifications = startNotificationListener(io, opts?.dbUrl ?? process.env.DATABASE_URL, app.log);
    app.addHook('onClose', async () => { await stopNotifications(); });

    return { app, db };
}
