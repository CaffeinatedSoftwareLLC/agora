import type { Pool } from 'pg';
import { stampAuthority } from '../direct-agents';
import { BOX_TERMINAL_OWNER_SQL } from './owner';

/**
 * The one statement of whose live terminal a session is, shared by viewerRole and by the list of a
 * person's own terminals (src/routes/live-terminal.ts), so the two cannot drift apart.
 * LIVE_SESSION_FROM_SQL brings `s` (agent_sessions), `srv`, `b` (its box, if any) and `p` into scope;
 * LIVE_SESSION_IS_LIVE_SQL is what makes a session a live terminal at all.
 */
export const LIVE_SESSION_FROM_SQL = `agent_sessions s JOIN servers srv ON srv.id = s.server_id
         LEFT JOIN agent_boxes b ON b.profile_id = s.profile_id LEFT JOIN agent_profiles p ON p.id = s.profile_id`;
export const LIVE_SESSION_OWNER_SQL = `(CASE WHEN b.id IS NULL THEN srv.owner_id ELSE ${BOX_TERMINAL_OWNER_SQL} END)`;
export const LIVE_SESSION_IS_LIVE_SQL = `s.live_mode AND s.state = 'live'`;

/**
 * The person's role for this live session, or null (which answers the same as "no such session").
 *
 * A boxed agent's terminal belongs to the box's owner (src/lib/boxes/owner.ts): 'owner' for that
 * one person and null for everyone else, the server owner and the channel's directors included.
 * It is that person's own CLI session, not a shared screen. A box with no owner, or one still to
 * be wiped after a change of owner, has nobody: null for everyone.
 *
 * A session without a box (none exists in this slice; a machine-host agent later) keeps the server
 * owner as 'owner' and lets the people who can direct agents in its channel watch.
 */
export async function viewerRole(db: Pool, sessionId: string, userId: string): Promise<'owner' | 'watcher' | null> {
    const row = (await db.query(
        `SELECT s.channel_id, s.server_id, u.account_status, u.bot, b.id AS box_id,
                ${LIVE_SESSION_OWNER_SQL} AS owner_id
         FROM ${LIVE_SESSION_FROM_SQL} JOIN users u ON u.id = $2
         WHERE s.id = $1 AND ${LIVE_SESSION_IS_LIVE_SQL}`, [sessionId, userId])).rows[0];
    if (!row || row.bot || row.account_status !== 'active') return null;
    if (row.owner_id?.trim() === userId.trim()) return 'owner';
    if (row.box_id) return null;
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const can = await stampAuthority(client, row.channel_id.trim(), userId, false);
        await client.query('ROLLBACK');
        return can ? 'watcher' : null;
    } catch { await client.query('ROLLBACK').catch(() => {}); return null; } finally { client.release(); }
}
