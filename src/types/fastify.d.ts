import type { PoolClient } from 'pg';

declare module 'fastify' {
    interface FastifyRequest {
        /** Per-request database client with active transaction. Set in onRequest hook. */
        dbClient: PoolClient | null;
        /** Authenticated user ID (human or bot). Set by requireAuth middleware. */
        userId: string;
        /** True when the request was authenticated with a Bot token. */
        isBot: boolean;
        /** The bot token's ID when the request was authenticated with a Bot token. */
        botTokenId?: string;
        /** True when a human was authenticated by the browser session cookie, not a header. */
        cookieAuth?: boolean;
        /** Set when the request was authenticated with an AgentHost token (only on /agent-hosts/@me/*). */
        agentHost?: { id: string; serverId: string };
        /** True when the user has instance admin privileges. Set by requireInstanceAdmin. */
        isInstanceAdmin: boolean;
        /** True once SET LOCAL ROLE app_user + app.current_user_id have been applied to this request. */
        rlsApplied?: boolean;
        /** Set when the request's transaction ends: true after COMMIT, false if the COMMIT failed. */
        txCommitted?: boolean;
        /** Original COMMIT failure, used to distinguish a dependency outage from a constraint failure. */
        txFailure?: unknown;
        /** Socket.IO events queued during the request, flushed after COMMIT. */
        pendingEvents: Array<{ event: string; room: string; data: any }>;
        /** Run once the request's transaction has committed, before open sockets are re-checked (gatewayAccessChanged). */
        beforeGatewayRefresh?: Array<() => void>;
        /** Async work started after COMMIT and not awaited (best effort). */
        afterCommit?: Array<() => Promise<void>>;
        /** User IDs to force-disconnect after COMMIT (e.g. suspended users). */
        pendingDisconnects: string[];
        /** Storage keys whose blobs are removed after COMMIT (files soft-deleted in this request). */
        pendingBlobRemovals?: string[];
        /** Set only after a session revocation effect actually succeeds. */
        gatewayAccessChanged?: boolean;
        /** Redis cache key for bot idempotency. Set when Idempotency-Key header is present. */
        idempotencyKey: string | undefined;
        /** Response body cached for idempotency replay. */
        idempotencyResponseBody: unknown;
    }

    interface FastifyInstance {
        db: import('pg').Pool;
        jwtSecret: string;
        io: import('socket.io').Server;
    }
}
