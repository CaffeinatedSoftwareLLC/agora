import { generateUlid } from '../utils/ulid';
import { readReceipt, recordHostCheck, receiptUpdate, type HostCheck, type Receipt } from './receipts';
import type { Notice } from './agent-runs';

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
export const HOST_READY_SECONDS = 120;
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
export async function pickTarget(db: any, receipt: Receipt, override?: string): Promise<CheckTarget | null> {
    if (override) {
        return (await db.query(`${TARGET_SELECT} WHERE ${READY} AND s.id = $2`, [receipt.channelId, override])).rows[0] ?? null;
    }
    if (receipt.sessionId) {
        const own = (await db.query(`${TARGET_SELECT} WHERE ${READY} AND s.id = $2`, [receipt.channelId, receipt.sessionId])).rows[0];
        if (own) return own;
    }
    const bound = (await db.query(
        `${TARGET_SELECT} JOIN agent_session_threads t ON t.thread_id = $2 AND btrim(s.id) = ANY(t.session_ids)
         WHERE ${READY} ORDER BY s.id DESC LIMIT 1`, [receipt.channelId, receipt.threadId])).rows[0];
    if (bound) return bound;
    return (await db.query(`${TARGET_SELECT} WHERE ${READY} ORDER BY (s.state = 'live') DESC, s.id DESC LIMIT 1`, [receipt.channelId])).rows[0] ?? null;
}

/** Give up on commit checks no host claimed in time, and say so on their receipts. */
export async function expireStaleChecks(db: any, scope: { sessionId?: string; hostId?: string }): Promise<Notice[]> {
    const rows = (await db.query(
        `UPDATE agent_workspace_commands SET status = 'failed', result = '{"error":"host_did_not_claim"}', finished_at = NOW()
         WHERE action = 'commit_check' AND status = 'queued' AND created_at < NOW() - make_interval(secs => ${QUEUED_EXPIRY_SECONDS})
           AND ($1::char(26) IS NULL OR session_id = $1) AND ($2::char(26) IS NULL OR host_id = $2)
         RETURNING payload`, [scope.sessionId ?? null, scope.hostId ?? null])).rows;
    const notices: Notice[] = [];
    for (const r of rows) {
        const n = await settle(db, r.payload, { status: 'failed', error: 'host_did_not_claim' });
        if (n) notices.push(n);
    }
    return notices;
}

/** Queue a check; the caller has checked who asks and that the sha was reported. */
export async function queueCheck(db: any, receipt: Receipt, sha: string, target: CheckTarget, userId: string): Promise<{ commandId: string; receipt: Receipt | null } | { busy: true }> {
    const busy = await db.query(`SELECT 1 FROM agent_workspace_commands WHERE session_id = $1 AND status IN ('queued','claimed')`, [target.sessionId]);
    if (busy.rows.length) return { busy: true };
    const commandId = generateUlid();
    await db.query(
        `INSERT INTO agent_workspace_commands (id, session_id, host_id, profile_generation, requested_by, action, payload)
         VALUES ($1, $2, $3, $4, $5, 'commit_check', $6)`,
        [commandId, target.sessionId, target.hostId, target.generation, userId, JSON.stringify({ sha, receiptId: receipt.id })]);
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
export async function settle(db: any, payload: { sha?: string; receiptId?: string } | null,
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
