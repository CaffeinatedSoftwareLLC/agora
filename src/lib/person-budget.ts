import { BOX_APPROVER_SQL } from './boxes/owner';
import { findPrice, listModelPrices } from './model-prices';
import { usageProvider } from './agent-usage';
import { boxLive } from './boxes/adapters';

/**
 * A budget per person (docs/budgets.md, migration 111).
 *
 * The server's owner may give a person an amount in US dollars. The cost of the hosted agents'
 * work booked to that person (the usage ledger's priced rows with their user_id, lib/agent-usage.ts)
 * is counted against it, and when it is used up Agora starts no more work for them until the owner
 * raises or resets it, or the month turns. No row means no limit.
 *
 * WHO WORK IS BOOKED TO (personOfBatch, decided once when a run is claimed and kept on the run,
 * `agent_runs.booked_to`, then on each of its ledger rows):
 *   1. the person who wrote the earliest message of the run's batch that a person wrote, lurk
 *      reads left out (they woke it);
 *   2. else, for a subtask's brief or summary (reason 'delegate'), the person the run that started
 *      the subtask was booked to: on the inbox row (`agent_inbox.booked_to`), else on the subtask
 *      session (`agent_sessions.booked_to`), both set by routes/subtasks.ts and lib/agent-subtasks.ts;
 *   3. else, when the batch holds the session's start notice (/start, /resume: `hello`) or lurk
 *      reads, the person who started or last resumed the session (`started_by`), if a person;
 *   4. else (a bot or a system event caused it) the box's owner: BOX_APPROVER_SQL, which is the
 *      server's owner for a box that has no owner;
 *   5. else, for an agent that is not in a box, the server's owner.
 * A live terminal has no runs: its usage is booked to the box's owner (the hub's `ownerId`, the same
 * BOX_APPROVER_SQL), the one person who sees and types in it.
 *
 * THE STOP is a check before work starts, not a meter that cuts work off. A run or live turn
 * already going is never stopped by it.
 *
 * WHAT IT CANNOT SEE: tokens the ledger could not price. They are shown beside the spend and are
 * not in it. So a budgeted person's agent must run on a model the price table has a row for
 * (checked before each run), and may not run in a live mode that reports no tokens.
 */

export type BudgetPeriod = 'none' | 'monthly';
/** A person's budget with what the ledger says against it. `unpricedTokens`: counted, in no cost. */
export interface BudgetState {
    serverId: string; userId: string; limitMicros: number; period: BudgetPeriod; countedFrom: string;
    /** Where the current period started; `resetsAt`: when the next starts (monthly), else null (only when the owner resets it) */
    periodStart: string; resetsAt: string | null;
    spentMicros: number; leftMicros: number; unpricedTokens: number; exhausted: boolean;
}

interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: any[]; rowCount?: number | null }> }

/** The largest budget the API takes: the largest whole number JSON carries exactly, far past any real amount */
export const MAX_BUDGET_MICROS = Number.MAX_SAFE_INTEGER;
const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
/** A BIGINT or NUMERIC sum as pg returns it (a string), as a number that never goes past the safe range */
const safe = (v: unknown): number => {
    const s = String(v ?? '0');
    return BigInt(s.split('.')[0] || '0') > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(s);
};

const MONTH_START_SQL = `(date_trunc('month', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`;
/** Where the current period starts: the month's first instant (UTC), or later if the budget was set or reset after it; for 'none', when it was set or reset. */
const PERIOD_START_SQL = `(CASE WHEN pb.period = 'monthly' THEN GREATEST(pb.counted_from, ${MONTH_START_SQL}) ELSE pb.counted_from END)`;

const STATE_SQL = `
    SELECT x.*, (x.spent >= x.limit_micros) AS exhausted FROM (
        SELECT btrim(pb.server_id) AS server_id, btrim(pb.user_id) AS user_id, pb.limit_micros, pb.period, pb.counted_from,
               ${PERIOD_START_SQL} AS period_start,
               CASE WHEN pb.period = 'monthly' THEN ${MONTH_START_SQL} + INTERVAL '1 month' END AS resets_at,
               COALESCE(u.spent, 0) AS spent, COALESCE(u.unpriced, 0) AS unpriced
        FROM person_budgets pb
        LEFT JOIN LATERAL (
            SELECT SUM(e.cost_micros) AS spent,
                   SUM(CASE WHEN e.cost_micros IS NULL THEN e.input_tokens::bigint + e.output_tokens + e.cached_input_tokens + e.cache_write_tokens ELSE 0 END + e.unsplit_tokens) AS unpriced
            FROM ai_usage_events e
            WHERE e.server_id = pb.server_id AND e.user_id = pb.user_id AND e.capability = 'agent' AND e.created_at >= ${PERIOD_START_SQL}
        ) u ON TRUE
        WHERE pb.server_id = $1 %WHERE%
    ) x`;

function stateOf(r: any): BudgetState {
    const limitMicros = safe(r.limit_micros), spentMicros = safe(r.spent);
    return {
        serverId: r.server_id, userId: r.user_id, limitMicros, period: r.period, countedFrom: iso(r.counted_from),
        periodStart: iso(r.period_start), resetsAt: r.resets_at ? iso(r.resets_at) : null,
        spentMicros, leftMicros: Math.max(0, limitMicros - spentMicros), unpricedTokens: safe(r.unpriced), exhausted: !!r.exhausted,
    };
}

/** One person's budget and spend, or null when they have no budget (no limit). Runs as the table owner. */
export async function budgetOf(db: Queryable, serverId: string, userId: string): Promise<BudgetState | null> {
    const r = (await db.query(STATE_SQL.replace('%WHERE%', 'AND pb.user_id = $2'), [serverId.trim(), userId.trim()])).rows[0];
    return r ? stateOf(r) : null;
}

/** Every budget of a server, for its owner. */
export async function budgetsOf(db: Queryable, serverId: string): Promise<BudgetState[]> {
    return (await db.query(STATE_SQL.replace('%WHERE%', ''), [serverId.trim()])).rows.map(stateOf);
}

/** Sets or changes a budget. `reset` starts the count again from now; a new budget counts from now anyway. */
export async function setBudget(db: Queryable, serverId: string, userId: string, limitMicros: number, period: BudgetPeriod, setBy: string, reset: boolean): Promise<void> {
    await db.query(
        `INSERT INTO person_budgets (server_id, user_id, limit_micros, period, set_by) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (server_id, user_id) DO UPDATE SET limit_micros = EXCLUDED.limit_micros, period = EXCLUDED.period, set_by = EXCLUDED.set_by,
            counted_from = CASE WHEN $6 THEN NOW() ELSE person_budgets.counted_from END, updated_at = NOW()`,
        [serverId, userId, limitMicros, period, setBy, reset]);
}

export async function removeBudget(db: Queryable, serverId: string, userId: string): Promise<boolean> {
    return ((await db.query(`DELETE FROM person_budgets WHERE server_id = $1 AND user_id = $2`, [serverId, userId])).rowCount ?? 0) > 0;
}

/**
 * Who a run that takes these inbox rows is booked to (the rule at the top of this file). Runs as
 * the table owner.
 */
export async function personOfBatch(c: Queryable, sessionId: string, inboxIds: string[]): Promise<string | null> {
    const author = (await c.query(
        `SELECT btrim(m.author_id) AS id FROM agent_inbox i JOIN messages m ON m.id = i.message_id JOIN users u ON u.id = m.author_id
         WHERE i.session_id = $1 AND i.id = ANY($2::char(26)[]) AND i.reason <> 'lurk' AND NOT u.bot
         ORDER BY i.id LIMIT 1`, [sessionId, inboxIds])).rows[0];
    if (author) return author.id;
    const r = (await c.query(
        `SELECT (SELECT btrim(i.booked_to) FROM agent_inbox i WHERE i.session_id = s.id AND i.id = ANY($2::char(26)[]) AND i.reason = 'delegate' AND i.booked_to IS NOT NULL
                 ORDER BY i.id LIMIT 1) AS delegated,
                CASE WHEN EXISTS (SELECT 1 FROM agent_inbox i WHERE i.session_id = s.id AND i.id = ANY($2::char(26)[]) AND i.reason = 'delegate')
                     THEN btrim(s.booked_to) END AS subtask_person,
                EXISTS (SELECT 1 FROM agent_inbox i WHERE i.session_id = s.id AND i.id = ANY($2::char(26)[]) AND (i.hello OR i.reason = 'lurk')) AS started,
                (SELECT btrim(u.id) FROM users u WHERE u.id = s.started_by AND NOT u.bot) AS starter,
                btrim((SELECT ${BOX_APPROVER_SQL} FROM agent_boxes b WHERE b.profile_id = p.id AND b.deleted_at IS NULL LIMIT 1)) AS box_owner,
                btrim(srv.owner_id) AS server_owner
         FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id JOIN servers srv ON srv.id = s.server_id
         WHERE s.id = $1`, [sessionId, inboxIds])).rows[0];
    if (!r) return null;
    return r.delegated || r.subtask_person || (r.started && r.starter) || r.box_owner || r.server_owner || null;
}

const usd = (micros: number): string => `$${(micros / 1_000_000).toFixed(2)}`;
const day = (isoTime: string): string => isoTime.slice(0, 10);

export type BudgetRefusal =
    | { kind: 'exhausted'; state: BudgetState }
    | { kind: 'unpriced_model'; state: BudgetState; model: string | null };

/**
 * Whether work may start for this person on this agent. Null: yes (no budget, or room in it and a
 * priced model). Otherwise why not.
 */
export async function budgetRefusal(c: Queryable, serverId: string, userId: string | null, agent: { adapter: string; model: string | null }): Promise<BudgetRefusal | null> {
    if (!userId) return null;
    const state = await budgetOf(c, serverId, userId);
    if (!state) return null;
    if (state.exhausted) return { kind: 'exhausted', state };
    const priced = !!agent.model && !!findPrice(await listModelPrices(c), agent.model, usageProvider(agent.adapter));
    return priced ? null : { kind: 'unpriced_model', state, model: agent.model };
}

/** How far back a budget's count goes, in words */
function since(s: BudgetState): string {
    return s.period === 'monthly' ? 'this month (UTC)' : `since ${day(s.periodStart)}`;
}

/**
 * The notice for work that was not started. Like the other limit notices (agent-budget-notice.ts)
 * it names the limit, the numbers, whose limit it is and the one action that lifts it.
 */
export function budgetNotice(agentName: string, personName: string, refusal: BudgetRefusal): string {
    const s = refusal.state;
    if (refusal.kind === 'exhausted') {
        const turn = s.period === 'monthly' && s.resetsAt ? ` It starts again on ${day(s.resetsAt)}.` : '';
        return `${agentName} was not woken: ${personName}'s budget on this server is used up (${usd(s.spentMicros)} of ${usd(s.limitMicros)} ${since(s)}).`
            + ` The messages are kept and reach the agent once there is room.${turn} To lift it, the server's owner raises or resets ${personName}'s budget in [Agent settings](/settings/agents#budgets).`;
    }
    const which = refusal.model ? `the model "${refusal.model}" has no price, so its cost could not be counted` : 'the agent has no model set, so its cost could not be counted';
    return `${agentName} was not woken: ${personName} has a budget on this server, and ${which}. The messages are kept.`
        + ` To lift it, an instance admin adds the model's price under Admin → Model prices${refusal.model ? '' : ', after the server\'s owner sets a model on the agent'}.`;
}

/** One short line for a refused request or a status. */
export function budgetSummary(refusal: BudgetRefusal): string {
    return refusal.kind === 'exhausted'
        ? `Budget used up: ${usd(refusal.state.spentMicros)} of ${usd(refusal.state.limitMicros)} ${since(refusal.state)}.`
        : `This person has a budget and ${refusal.model ? `the model "${refusal.model}" has no price` : 'the agent has no model set'}.`;
}

/**
 * A live terminal (lib/boxes/live-hub.ts asks before it hands messages to the CLI). The text of the
 * notice when nothing may be handed over for now, else null. `ownerId`: the person the session's use
 * is booked to (the box's owner). `countsTokens`: the harness reports its token use in live mode
 * (boxes/adapters.ts `live.tokens`); one that does not cannot run for a budgeted person at all.
 */
export async function liveHold(db: Queryable, sessionId: string, ownerId: string | null, countsTokens: boolean): Promise<string | null> {
    if (!ownerId) return null;
    const a = (await db.query(
        `SELECT btrim(s.server_id) AS server_id, p.name, p.adapter, p.model, (SELECT username FROM users WHERE id = $2) AS who
         FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [sessionId, ownerId])).rows[0];
    if (!a) return null;
    const who = a.who ?? 'the box owner';
    if (!countsTokens) {
        return await budgetOf(db, a.server_id, ownerId)
            ? `${a.name} was not woken: ${who} has a budget on this server, and ${a.name} runs in a live terminal mode that does not count tokens, so its use could not be counted against it. The messages are kept.`
              + ` To lift it, the server's owner switches the agent back to per-wake runs, or removes ${who}'s budget, in [Agent settings](/settings/agents#budgets).`
            : null;
    }
    const refusal = await budgetRefusal(db, a.server_id, ownerId, { adapter: a.adapter, model: a.model ?? null });
    return refusal ? budgetNotice(a.name, who, refusal) : null;
}

/**
 * The refusal (a 409 body) when this box's agent is in a live mode that reports no tokens and
 * `personId`, the person its use would be booked to, has a budget: giving the box to them
 * (routes/boxes.ts PATCH ownerId) or restoring it while they own it. Null: allowed.
 */
export async function unmeteredBoxRefusal(db: Queryable, boxId: string, personId: string | null): Promise<{ error: string; boxes: string[]; message: string } | null> {
    if (!personId) return null;
    const r = (await db.query(
        `SELECT p.name, p.adapter, p.session_mode, btrim(b.server_id) AS server_id, (SELECT username FROM users WHERE id = $2) AS who
         FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id WHERE b.id = $1`, [boxId, personId.trim()])).rows[0];
    if (!r || r.session_mode !== 'live' || boxLive(r.adapter)?.tokens) return null;
    if (!await budgetOf(db, r.server_id, personId)) return null;
    return { error: 'budget_needs_token_counts', boxes: [r.name],
        message: `${r.who ?? 'That person'} has a budget on this server, and the box "${r.name}" is in live terminal mode, which does not count tokens, so its use could not be counted against the budget. Switch it to per-wake runs first.` };
}

/**
 * Boxes of this person, in a server, whose agent runs in a live mode that reports no tokens:
 * a budget for them is refused while there is one (routes/budgets.ts). `live`: the adapters whose
 * live mode reports tokens are left out by the caller (boxes/adapters.ts).
 */
export async function liveBoxesOf(db: Queryable, serverId: string, userId: string): Promise<Array<{ name: string; adapter: string }>> {
    return (await db.query(
        `SELECT p.name, p.adapter FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id JOIN servers srv ON srv.id = b.server_id
         WHERE b.server_id = $1 AND b.deleted_at IS NULL AND p.session_mode = 'live' AND ${BOX_APPROVER_SQL} = $2 ORDER BY p.name`,
        [serverId, userId])).rows;
}
