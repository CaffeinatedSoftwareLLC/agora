import type { PoolClient } from 'pg';
import { expireLiveRequests } from './agent-permissions';
import { budgetShelveNotice, creditShelveNotice, limitOf, type ExhaustedBudget } from './agent-budget-notice';
import { notifySession, type SessionAlert } from './notifications';
import { postNotice, sessionUpdate, type Notice } from './agent-run-core';
import type { Queryable } from './db-types';
/**
 * Token and wake limits for a session and the subtasks above it, and shelving a session that has
 * reached one (docs/agent-limits.md). Split from agent-runs.ts; its public names are re-exported there.
 */

/** `budget` null: that session has no token limit. */
interface Spend { id: string; depth: number; budget: number | null; spent: number; /** The limit is the session's own, not its profile's. */ own: boolean }

/**
 * This session and each parent above it (depth 0 is the session), with its token budget and
 * what it and all its subtasks have spent: a subtask's tokens count against every parent
 * above it (docs/task-board.md). Reads only: never locks a parent, so a child's run can't
 * deadlock with its parent's.
 */
async function familySpend(c: Queryable, sessionId: string): Promise<Spend[]> {
    const r = await c.query(
        `WITH RECURSIVE up AS (
             SELECT id, parent_session_id, 0 AS depth FROM agent_sessions WHERE id = $1
             UNION ALL
             SELECT p.id, p.parent_session_id, up.depth + 1 FROM agent_sessions p JOIN up ON p.id = up.parent_session_id WHERE up.depth < ${MAX_SUBTASK_DEPTH}
         ), down AS (
             SELECT id AS root, id, 0 AS depth FROM up
             UNION ALL
             SELECT down.root, s.id, down.depth + 1 FROM agent_sessions s JOIN down ON s.parent_session_id = down.id WHERE down.depth < ${MAX_SUBTASK_DEPTH}
         )
         SELECT btrim(r.id) AS id, up.depth, COALESCE(r.token_budget, p.token_budget) AS budget, r.token_budget IS NOT NULL AS own, SUM(s.tokens_used) AS spent
         FROM down
         JOIN agent_sessions s ON s.id = down.id
         JOIN agent_sessions r ON r.id = down.root JOIN agent_profiles p ON p.id = r.profile_id
         JOIN up ON up.id = down.root
         GROUP BY r.id, up.depth, r.token_budget, p.token_budget
         ORDER BY up.depth`,
        [sessionId]
    );
    return r.rows.map((row: any) => ({ id: row.id, depth: row.depth, budget: limitOf(row.budget), spent: Number(row.spent), own: !!row.own }));
}

/**
 * The limit that stops this session now, or null: its profile's wake limit, else a token limit
 * (its own, or a parent's it spends from). Read from the profile each time, so a limit the owner
 * raises or removes in Settings → Agents applies to sessions that already exist.
 */
export async function limitReached(c: Queryable, sessionId: string): Promise<ExhaustedBudget | null> {
    const w = (await c.query(`SELECT s.wakes_used, p.wake_budget FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [sessionId])).rows[0];
    const wakeLimit = limitOf(w?.wake_budget);
    if (wakeLimit !== null && w.wakes_used >= wakeLimit) return { sessionId: sessionId.trim(), kind: 'wake', used: w.wakes_used, limit: wakeLimit };
    return exhaustedTokenBudget(c, sessionId);
}

export async function exhaustedTokenBudget(c: Queryable, sessionId: string): Promise<ExhaustedBudget | null> {
    const spent = (await familySpend(c, sessionId)).find(s => s.budget !== null && s.spent >= s.budget);
    return spent ? { sessionId: spent.id, kind: 'token', used: spent.spent, limit: spent.budget!, source: spent.own ? 'session' : 'agent' } : null;
}

/** Tokens this session may still spend: the least any limit in its family has left; null when none has a limit. */
export async function budgetRemaining(c: Queryable, sessionId: string): Promise<number | null> {
    const left = (await familySpend(c, sessionId)).filter(s => s.budget !== null).map(s => s.budget! - s.spent);
    return left.length ? Math.min(...left) : null;
}

/** How deep subtasks may nest: a parent, its child and a grandchild. */
export const MAX_SUBTASK_DEPTH = 2;

export async function shelveForBudget(c: PoolClient, sessionId: string, channelId: string, profileName: string, notices: Notice[], exhausted: ExhaustedBudget) {
    await shelveWithNotice(c, sessionId, channelId, notices, 'budget', budgetShelveNotice(profileName, sessionId, exhausted), exhausted);
}

/**
 * The host stopped a run because the profile's API key is out of credit (agora-host
 * `credit_exhausted`, e.g. an OpenRouter key whose credit limit is used up). Every further
 * wake would fail the same way, so the session is shelved like one over its own budget.
 */
export async function shelveForCredit(c: PoolClient, run: any, notices: Notice[]) {
    const s = await c.query(`SELECT s.state, s.channel_id, p.name, p.api_key_env FROM agent_sessions s
        JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [run.session_id]);
    const session = s.rows[0];
    if (run.cancel_requested || session?.state !== 'live') return;
    await shelveWithNotice(c, run.session_id.trim(), session.channel_id.trim(), notices, 'credit', creditShelveNotice(session.name, run.session_id.trim(), session.api_key_env ?? null), { kind: 'credit' });
}

/**
 * `stop` is what stopped the session (agent_sessions.limit_stop): both stops shelve with
 * end_reason 'budget', and the UI and session_list name the real one from it. A resume clears it.
 */
async function shelveWithNotice(c: PoolClient, sessionId: string, channelId: string, notices: Notice[], alert: SessionAlert, text: string,
    stop: ExhaustedBudget | { kind: 'credit' }) {
    await c.query(
        `UPDATE agent_sessions SET state = 'shelved', end_reason = 'budget', shelved_at = NOW(), limit_stop = $2 WHERE id = $1 AND state = 'live'`,
        [sessionId, JSON.stringify(stop)]
    );
    await c.query(`UPDATE agent_runs SET cancel_requested = true, cancel_reason = 'budget' WHERE session_id = $1 AND status = 'claimed'`, [sessionId]);
    await expireLiveRequests(c, { sessionIds: [sessionId] }, 'stopped', notices);
    notices.push(await sessionUpdate(c, sessionId, false));
    notices.push(await postNotice(c, channelId, text));
    await notifySession(c, sessionId, alert);
}

export async function enforceTokenBudget(c: PoolClient, sessionId: string, notices: Notice[]) {
    const r = await c.query(`SELECT s.state, s.channel_id, p.name
        FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [sessionId]);
    const s = r.rows[0];
    if (s?.state !== 'live') return;
    const exhausted = await exhaustedTokenBudget(c, sessionId);
    if (exhausted) await shelveForBudget(c, sessionId, s.channel_id.trim(), s.name, notices, exhausted);
}
