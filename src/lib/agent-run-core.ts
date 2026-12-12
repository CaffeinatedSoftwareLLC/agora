import { createHash } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { generateUlid } from '../utils/ulid';
import type { Queryable } from './db-types';

/**
 * What every part of the run lifecycle shares: the channel events a transaction queues, the host
 * identity, the lease length, the short transaction wrapper and the system-notice writers.
 * agent-runs.ts re-exports the parts other files import.
 */

export const LEASE_SECONDS = 120;

/** A channel event to emit after the transaction that produced it commits. */
export interface Notice { channelId: string; event: any; eventName?: 'Message' | 'MessageUpdate' | 'AgentSessionUpdate' | 'ThreadMetadataUpdate' | 'TaskCardUpdate' | 'AgentRunProgress' | 'ReceiptUpdate' }

export interface Host { id: string; serverId: string }

/** The host's token was revoked after the request authenticated. */
export class HostRevokedError extends Error {
    constructor() { super('host_revoked'); }
}

export function hashClaimToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

export async function inTx<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

/**
 * Insert a system notice in a channel, or as a reply in `threadId`; returns the socket event
 * to emit after commit. A thread reply also needs threadReplyCounted.
 */
export async function postNotice(c: Queryable, channelId: string, content: string, threadId: string | null = null): Promise<Notice> {
    const id = generateUlid();
    await c.query(
        `INSERT INTO messages (id, channel_id, author_id, content, system_event, thread_id)
         VALUES ($1, $2, NULL, $3, 'agent_session', $4)`,
        [id, channelId, content, threadId]
    );
    return {
        channelId: channelId.trim(),
        event: {
            id, content, authorId: null, authorUsername: null,
            channelId: channelId.trim(), createdAt: new Date().toISOString(), systemEvent: 'agent_session',
            ...(threadId ? { threadId: threadId.trim() } : {}),
        },
    };
}

/** A reply was added to a thread: count it on the parent; returns the thread's update event. */
export async function threadReplyCounted(c: Queryable, channelId: string, threadId: string): Promise<Notice> {
    const parent = await c.query(
        `UPDATE messages SET reply_count = reply_count + 1, last_reply_at = NOW() WHERE id = $1
         RETURNING reply_count, last_reply_at, thread_closed_at`,
        [threadId]
    );
    return {
        channelId: channelId.trim(), eventName: 'ThreadMetadataUpdate',
        event: { channelId: channelId.trim(), messageId: threadId.trim(), replyCount: parent.rows[0].reply_count,
            lastReplyAt: parent.rows[0].last_reply_at, threadClosedAt: parent.rows[0].thread_closed_at ?? null },
    };
}

/** A session notice: in the session's own thread for a task card or subtask session, else in the channel. */
export async function postSessionNotice(c: Queryable, channelId: string, threadId: string | null, content: string): Promise<Notice[]> {
    const notice = await postNotice(c, channelId, content, threadId);
    return threadId ? [notice, await threadReplyCounted(c, channelId, threadId)] : [notice];
}

export async function sessionUpdate(c: Queryable, sessionId: string, running: boolean): Promise<Notice> {
    const result = await c.query(`SELECT s.channel_id, s.state, s.end_reason, s.limit_stop, s.sleeping_until, s.kind, s.working, s.tool_calls,
        (SELECT json_build_object('id', btrim(r.id), 'status', r.status, 'startedAt', r.created_at,
            'finishedAt', r.finished_at, 'error', r.error, 'changedPaths', r.changed_paths)
         FROM agent_runs r WHERE r.session_id = s.id ORDER BY r.created_at DESC, r.id DESC LIMIT 1) AS run
        FROM agent_sessions s WHERE s.id = $1`, [sessionId]);
    const row = result.rows[0];
    const channelId = row.channel_id.trim();
    // A terminal session (#112) has no runs: "running" is what its agora-mcp last reported
    const terminal = row.kind === 'terminal';
    return { channelId, eventName: 'AgentSessionUpdate', event: { channelId, sessionId: sessionId.trim(), kind: row.kind,
        running: terminal ? row.state === 'live' && !!row.working : row.run?.status === 'claimed' && running,
        ...(terminal ? { toolCalls: row.tool_calls } : {}),
        run: row.run, state: row.state, endReason: row.end_reason, limitStop: row.limit_stop ?? null, sleepingUntil: row.sleeping_until ?? null } };
}
