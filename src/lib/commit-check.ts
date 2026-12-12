import { generateUlid } from '../utils/ulid';
import { quietly, readReceipt, recordHostCheck, receiptUpdate, type HostCheck, type Receipt } from './receipts';
import type { Notice } from './agent-runs';
import type { Queryable } from './db-types';

/**
 * Checking a reported commit on an agent host (docs/receipts.md, U5 of the receipts ledger).
 *
 * A claim's author may report a commit sha (`receipt_attach`). The owner or a director can ask an
 * agent host whether that commit exists in the profile's repository: a `commit_check` workspace
 * command, which the host runs read-only in the profile's workdir (agora-host/src/review.ts). The
 * answer goes into the claim's `evidence.hostChecks`, keyed by the sha as reported. It never changes
 * the grade: a commit that exists says nothing about who made it or whether it does what the claim says.
 *
 * Every function here runs as the service role (asService), after the route's own checks.
 */

/** A host counts as able to check while it polled with `?caps=commit_check` this recently. */
const HOST_READY_SECONDS = 120;
/** A check nobody claimed in this time is given up, so it never holds the session's command slot. */
export const QUEUED_EXPIRY_SECONDS = 300;

export interface CheckTarget { sessionId: string; hostId: string; generation: number; profile: string; workdirAlias: string }

/** Sessions whose host is online, not revoked, and said lately that it can run commit_check. */
const READY = `s.channel_id = $1 AND s.kind = 'hosted' AND h.revoked_at IS NULL
    AND h.commit_check_seen_at > NOW() - make_interval(secs => ${HOST_READY_SECONDS})`;
const TARGET_SELECT = `SELECT btrim(s.id) AS "sessionId", btrim(p.host_id) AS "hostId", p.generation, p.name AS profile, p.workdir_alias AS "workdirAlias"
    FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id JOIN agent_hosts h ON h.id = p.host_id`;

/**
 * Which session's host checks the commit, in this order: the one the caller named; the claim's own
 * session; a session bound to the claim's thread; the newest session in the channel. Only sessions
 * on a host that can check now. Null when there is none.
 */
export async function pickTarget(db: Queryable, receipt: Receipt, override?: string): Promise<CheckTarget | null> {
    if (override) {
        return (await db.query(`${TARGET_SELECT} WHERE ${READY} AND s.id = $2`, [receipt.channelId, override])).rows[0] ?? null;
    }
    if (receipt.sessionId) {
        const own = (await db.query(`${TARGET_SELECT} WHERE ${READY} AND s.id = $2`, [receipt.channelId, receipt.sessionId])).rows[0];
        if (own) return own;
    }
    // Bound to the thread: a thread-scoped session (task card, subtask), or one in the thread's protocol session
    const bound = (await db.query(
        `${TARGET_SELECT} WHERE ${READY} AND (s.thread_id = $2
             OR EXISTS (SELECT 1 FROM agent_session_threads t WHERE t.thread_id = $2 AND btrim(s.id) = ANY(t.session_ids)))
         ORDER BY (s.state = 'live') DESC, s.id DESC LIMIT 1`, [receipt.channelId, receipt.threadId])).rows[0];
    if (bound) return bound;
    return (await db.query(`${TARGET_SELECT} WHERE ${READY} ORDER BY (s.state = 'live') DESC, s.id DESC LIMIT 1`, [receipt.channelId])).rows[0] ?? null;
}

/**
 * Give up on commit checks no host claimed in time (`host_did_not_claim`) and on claimed ones whose
 * lease ran out (`host_timeout`), and say so on their receipts. Scoped to a session, a host or a channel.
 */
export async function expireStaleChecks(db: Queryable, scope: { sessionId?: string; hostId?: string; channelId?: string }): Promise<Notice[]> {
    if (!scope.sessionId && !scope.hostId && !scope.channelId) throw new Error('expireStaleChecks needs a scope');
    const rows = (await db.query(
        `UPDATE agent_workspace_commands c
         SET status = 'failed', finished_at = NOW(),
             result = CASE WHEN c.status = 'queued' THEN '{"error":"host_did_not_claim"}'::jsonb ELSE '{"error":"host_timeout"}'::jsonb END
         WHERE c.action = 'commit_check'
           AND ((c.status = 'queued' AND c.created_at < NOW() - make_interval(secs => ${QUEUED_EXPIRY_SECONDS}))
                OR (c.status = 'claimed' AND c.lease_until < NOW()))
           AND ($1::char(26) IS NULL OR c.session_id = $1) AND ($2::char(26) IS NULL OR c.host_id = $2)
           AND ($3::char(26) IS NULL OR EXISTS (SELECT 1 FROM agent_sessions s WHERE s.id = c.session_id AND s.channel_id = $3))
         RETURNING c.payload, c.result`, [scope.sessionId ?? null, scope.hostId ?? null, scope.channelId ?? null])).rows;
    const notices: Notice[] = [];
    for (const r of rows) {
        const n = await settle(db, r.payload, { status: 'failed', error: r.result?.error ?? 'host_timeout' });
        if (n) notices.push(n);
    }
    return notices;
}

/** For a read of a channel's receipts: settle its stale checks, as the ledger's service role, never failing the read. */
export function settleStaleChecks(db: Queryable, channelId: string, log?: { warn: (obj: unknown, msg?: string) => void }): Promise<Notice[]> {
    return quietly(db, log, `commit checks in channel ${channelId}`, [], () => expireStaleChecks(db, { channelId }));
}

/**
 * Queue a check; the caller has checked who asks and that the sha was reported. Locks the profile and
 * the session in the same order as the other workspace commands (workspace-review.ts boundSession) and
 * re-checks the binding, so a profile edit or a second click never slips past. Busy: another command.
 */
export async function queueCheck(db: Queryable, receipt: Receipt, sha: string, target: CheckTarget, userId: string): Promise<{ commandId: string; receipt: Receipt | null } | { busy: true } | { gone: true }> {
    const profile = (await db.query('SELECT profile_id FROM agent_sessions WHERE id = $1', [target.sessionId])).rows[0];
    if (!profile) return { gone: true };
    await db.query('SELECT 1 FROM agent_profiles WHERE id = $1 FOR SHARE', [profile.profile_id]);
    const bound = (await db.query(
        `SELECT btrim(p.host_id) AS host_id, p.generation FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id
         WHERE s.id = $1 FOR UPDATE OF s`, [target.sessionId])).rows[0];
    if (!bound || bound.host_id !== target.hostId || bound.generation !== target.generation) return { gone: true };
    const busy = await db.query(`SELECT 1 FROM agent_workspace_commands WHERE session_id = $1 AND status IN ('queued','claimed')`, [target.sessionId]);
    if (busy.rows.length) return { busy: true };
    const commandId = generateUlid();
    // A racing insert of another command for the session hits the one-active-command index: busy, not a 500
    await db.query('SAVEPOINT commit_check_insert');
    try {
        await db.query(
            `INSERT INTO agent_workspace_commands (id, session_id, host_id, profile_generation, requested_by, action, payload)
             VALUES ($1, $2, $3, $4, $5, 'commit_check', $6)`,
            [commandId, target.sessionId, target.hostId, target.generation, userId, JSON.stringify({ sha, receiptId: receipt.id })]);
        await db.query('RELEASE SAVEPOINT commit_check_insert');
    } catch (err: any) {
        await db.query('ROLLBACK TO SAVEPOINT commit_check_insert');
        if (err?.code === '23505') return { busy: true };
        throw err;
    }
    const check: HostCheck = {
        status: 'queued', sha, commit: null, branches: [], profile: target.profile, workdirAlias: target.workdirAlias,
        requestedBy: userId.trim(), requestedAt: new Date().toISOString(), checkedAt: null, error: null,
    };
    return { commandId, receipt: await recordHostCheck(db, receipt.id, sha, check) };
}

/**
 * The host's answer (or a failure), onto the claim the command was for. Keeps what was asked
 * (profile, workdir alias, who asked) and adds what came back. Returns the receipt's update event.
 */
export async function settle(db: Queryable, payload: { sha?: string; receiptId?: string } | null,
                             outcome: { status: 'found' | 'not_found' | 'failed'; commit?: string; branches?: string[]; error?: string }): Promise<Notice | null> {
    if (!payload?.receiptId || !payload.sha) return null;
    const receipt = await readReceipt(db, payload.receiptId);
    if (!receipt) return null;
    const asked = (receipt.evidence?.hostChecks as Record<string, HostCheck> | undefined)?.[payload.sha];
    const check: HostCheck = {
        status: outcome.status, sha: payload.sha,
        commit: outcome.status === 'found' ? outcome.commit ?? null : null,
        branches: outcome.status === 'found' ? (outcome.branches ?? []).slice(0, 20) : [],
        profile: asked?.profile ?? null, workdirAlias: asked?.workdirAlias ?? null,
        requestedBy: asked?.requestedBy ?? null, requestedAt: asked?.requestedAt ?? null,
        checkedAt: new Date().toISOString(), error: outcome.status === 'failed' ? outcome.error ?? 'commit_check_failed' : null,
    };
    const updated = await recordHostCheck(db, receipt.id, payload.sha, check);
    return updated ? receiptUpdate(updated) : null;
}
