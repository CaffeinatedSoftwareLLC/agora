import { createHash, randomBytes } from 'crypto';
import type { Pool, PoolClient } from 'pg';
import { generateUlid } from '../utils/ulid';
import { displayName } from './message-envelope';
import { claimHandoffs } from './handoffs';
import { readAuthorities, stampAuthority } from './direct-agents';
import { takeGrants } from './agent-permissions';
import { lurkBatchReady } from './agent-lurk';
import { actsAsOwner, consumeRunApproval, ownerBotOf, runApprovalGate, RUN_APPROVAL_TTL_HOURS, planNotice, startedByNotice, PLAN_OWNER_SQL, subscriptionWakesOf, WAKE_AUTH_SQL } from './provider-terms';
import { SESSION_COMMAND_HOLDS_SQL } from './session-commands';
import { claimProject, ownerAuthoredProject, readProject, type ClaimProject } from './channel-projects';
import { limitOf } from './agent-budget-notice';
import { budgetNotice, budgetRefusal, personOfBatch } from './person-budget';
import { HostRevokedError, hashClaimToken, inTx, LEASE_SECONDS, postNotice, postSessionNotice, sessionUpdate, type Host, type Notice } from './agent-run-core';
import { limitReached, shelveForBudget } from './agent-run-limits';

/**
 * Claiming: an agent host takes the next session with work, and the checks each wake row passes
 * first (docs/agent-sessions.md). Split from agent-runs.ts; its public names are re-exported there.
 */

const HEARTBEAT_SECONDS = 30;
const MAX_BATCH = 20;

/** The longest run time an agora-host from Agora 0.4.0 or earlier accepts in a claim. */
const LEGACY_HOST_MAX_SECONDS = 86400;


function deliveryKeyFor(inboxIds: string[]): string {
    return 'dk_' + createHash('sha256').update([...inboxIds].sort().join(',')).digest('hex').slice(0, 32);
}

export interface ClaimResult {
    run: {
        id: string; claimToken: string; attempt: number; deliveryKey: string;
        leaseSeconds: number; leaseUntil: string; heartbeatSeconds: number;
        /** The run time limit in seconds; null: none (docs/agent-limits.md). */
        timeLimitSeconds: number | null;
        /** For an agora-host from Agora 0.4.0 or earlier, which needs a number of at most a day here; a newer host reads timeLimitSeconds. */
        timeoutSeconds: number;
        grantedTools: string[];
        /** The owner approved this run on its card (profiles with run approval). */
        ownerApproved: boolean;
    };
    session: {
        id: string; channelId: string; channelName: string;
        nativeSessionId: string | null; summary: string | null;
        wakesUsed: number; tokensUsed: number;
        /** The session's limits; null: none. */
        wakeLimit: number | null; tokenLimit: number | null;
        /** For an agora-host from Agora 0.4.0 or earlier, which needs numbers here (0 when there is no limit); nothing reads them. */
        wakeBudget: number; tokenBudget: number;
        wokeFromSleep: boolean;
        lurkMode: 'quiet' | 'balanced' | 'vocal' | null;
        /** The profile's plan owner started or last resumed this session (provider-terms.ts). */
        startedByOwner: boolean;
        /** A task card or subtask session works only in this thread (docs/task-board.md). */
        threadId: string | null;
        /** A subtask's parent session: the child's summary is posted back to it. */
        parentSessionId: string | null;
        scope: { kind: 'task' | 'subtask'; title: string } | null;
    };
    profile: {
        id: string; name: string; botId: string; adapter: string;
        authMode: 'subscription' | 'api_key' | 'siwc'; runApproval: boolean;
        /** Whose plan a 'subscription' or 'siwc' profile runs on; null for api_key or not yet connected. */
        planOwnerId: string | null;
        model: string | null; effort: string | null; workdirAlias: string;
        toolPresets: string[]; allowedTools: string[];
        /** "Show live output" is on for this agent (docs/live-output.md). */
        liveOutput: boolean;
    };
    /** The channel's pinned instructions and files (channel-projects.ts); null when there are none. */
    project: ClaimProject | null;
    /** The owner's verify command for this channel; the host runs it only if its config allows it. */
    verify: { command: string; maxRetries: number } | null;
    inbox: Array<{
        messageId: string; threadId: string | null; reason: string;
        authorId: string | null; authorName: string | null; authorBot: boolean;
        authority: 'owner' | 'director' | null; content: string | null; createdAt: string;
        /**
         * Plan-owned sessions only: the author is the plan owner's own bot and the server's
         * subscription_wakes is 'owner_bots', so its direct and lurk wakes count as the plan
         * owner's (provider-terms.ts). The host's checkTerms reads it.
         */
        ownerBot?: boolean;
        /**
         * A direct wake by the owner's own bot, which the server counted as the owner's automation (the
         * owner's authority or the main owner-bot rule): the host's prompt tags the message [OWNER'S BOT].
         * Never set on lurk, hand-off or protocol rows.
         */
        ownerBotDirect?: boolean;
    }>;
    /** Handoff offers in this batch addressed to the session, and handoffs that made it a thread's owner (handoffs.ts). */
    handoffs: Array<{ offerId: string; threadId: string; from: string; status: 'pending' | 'accepted';
        branch: string | null; headSha: string | null; senderRunning: boolean }>;
}

/** Try to claim work for this host. Returns null when there is none right now. */
export async function claimNext(pool: Pool, host: Host, notices: Notice[]): Promise<ClaimResult | null> {
    const candidates = await pool.query(
        `SELECT s.id FROM agent_sessions s
         JOIN agent_profiles p ON p.id = s.profile_id
         WHERE p.host_id = $1 AND p.server_id = $2 AND s.state = 'live'
           -- A live-terminal session runs no per-wake runs (migration 104)
           AND NOT s.live_mode
           -- The owner has a terminal open in this agent's box: no new wake until it closes
           -- (docs/box-terminal.md). A run already working is not touched.
           AND NOT EXISTS (SELECT 1 FROM agent_boxes xb JOIN box_shell_sessions sh ON sh.box_id = xb.id AND sh.state <> 'closed'
                           WHERE xb.profile_id = p.id)
           AND (s.sleeping_until IS NULL OR s.sleeping_until <= NOW())
           AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = s.id AND r.status = 'claimed')
           -- Waiting for the owner to answer a run approval card
           AND NOT (p.run_approval AND EXISTS (SELECT 1 FROM agent_run_approvals a WHERE a.session_id = s.id AND a.status = 'pending'
                    AND a.created_at > NOW() - make_interval(hours => $3)))
           AND (EXISTS (SELECT 1 FROM agent_batches b WHERE b.session_id = s.id AND b.status = 'retry')
                OR EXISTS (SELECT 1 FROM agent_inbox i WHERE i.session_id = s.id AND i.batch_id IS NULL AND i.acked_at IS NULL))
         -- Sessions held for a person's budget (claimSession) last, so they never crowd out the others
         ORDER BY s.budget_held_at NULLS FIRST, s.last_active_at
         LIMIT 10`,
        [host.id, host.serverId, RUN_APPROVAL_TTL_HOURS]
    );
    for (const row of candidates.rows) {
        const result = await inTx(pool, c => claimSession(c, host, row.id.trim(), notices));
        if (result) return result;
    }
    return null;
}

async function claimSession(c: PoolClient, host: Host, sessionId: string, notices: Notice[]): Promise<ClaimResult | null> {
    // 1. Lock the session; skip it if another claim holds it or a run is active
    const s = await c.query(
        `SELECT s.*, p.name AS profile_name, p.adapter, p.model, p.effort, p.workdir_alias, p.wake_budget,
                COALESCE(s.token_budget, p.token_budget) AS token_budget, p.run_timeout_sec, p.generation, p.host_id, ch.name AS channel_name,
                p.tool_presets, p.allowed_tools, p.show_live_output, (s.sleeping_until > NOW()) AS asleep,
                ${WAKE_AUTH_SQL} AS auth_mode, p.run_approval, ${PLAN_OWNER_SQL} AS plan_owner_id,
                (s.started_by IS NOT NULL AND s.started_by = ${PLAN_OWNER_SQL}) AS started_by_owner, srv.subscription_wakes,
                (SELECT t.title FROM task_cards t WHERE t.session_id = s.id) AS task_title
         FROM agent_sessions s
         JOIN agent_profiles p ON p.id = s.profile_id
         JOIN channels ch ON ch.id = s.channel_id
         JOIN servers srv ON srv.id = s.server_id
         WHERE s.id = $1 AND p.host_id = $2 AND s.server_id = $3
         FOR UPDATE OF s SKIP LOCKED`,
        [sessionId, host.id, host.serverId]
    );
    const session = s.rows[0];
    if (!session || session.state !== 'live' || session.asleep) return null;
    // A receipt's commit check only reads the profile's repository: it never holds a run back
    if ((await c.query(`SELECT 1 FROM agent_workspace_commands WHERE session_id=$1 AND status IN ('queued','claimed') AND action <> 'commit_check'`, [sessionId])).rows.length) return null;
    // A queued /compact or /clear goes before the next run (src/lib/session-commands.ts)
    if ((await c.query(SESSION_COMMAND_HOLDS_SQL('$1'), [sessionId])).rows.length) return null;
    const active = await c.query(`SELECT 1 FROM agent_runs WHERE session_id = $1 AND status = 'claimed'`, [sessionId]);
    if (active.rows.length > 0) return null;
    // The host may have been revoked while its long poll was waiting
    const hostOk = await c.query(`SELECT 1 FROM agent_hosts WHERE id = $1 AND revoked_at IS NULL FOR SHARE`, [host.id]);
    if (hostOk.rows.length === 0) throw new HostRevokedError();

    const channelId = session.channel_id.trim();
    const botId = session.bot_id.trim();

    // 2. Budgets; a subtask also stops when a parent's budget is used up
    const exhausted = await limitReached(c, sessionId);
    if (exhausted) {
        await shelveForBudget(c, sessionId, channelId, session.profile_name, notices, exhausted);
        return null;
    }

    // The agent must still be able to act in this channel at all
    if (!await botCanAct(c, botId, channelId)) {
        await c.query(
            `UPDATE agent_inbox SET acked_at = NOW() WHERE session_id = $1 AND acked_at IS NULL`,
            [sessionId]
        );
        await c.query(
            `UPDATE agent_batches SET status = 'dropped', finished_at = NOW() WHERE session_id = $1 AND status = 'retry'`,
            [sessionId]
        );
        return null;
    }

    // A session that slept through a rate limit (#87) wakes with everything held for it:
    // the batch that hit the limit goes back into the inbox and one new batch takes the
    // oldest rows, so the held messages arrive together in one turn.
    const wokeFromSleep = session.sleeping_until !== null;
    if (wokeFromSleep) {
        await c.query(
            `UPDATE agent_inbox SET batch_id = NULL
             WHERE acked_at IS NULL AND batch_id IN (SELECT id FROM agent_batches WHERE session_id = $1 AND status = 'retry')`,
            [sessionId]
        );
        await c.query(`UPDATE agent_batches SET status = 'dropped', finished_at = NOW() WHERE session_id = $1 AND status = 'retry'`, [sessionId]);
        await c.query(`UPDATE agent_sessions SET sleeping_until = NULL WHERE id = $1`, [sessionId]);
    }

    // 3. Pick the batch: a retry first, unchanged; otherwise the oldest pending rows
    let batchId: string;
    let attempt: number;
    const retry = await c.query(
        `SELECT id, delivery_key, attempts FROM agent_batches
         WHERE session_id = $1 AND status = 'retry' ORDER BY created_at LIMIT 1`,
        [sessionId]
    );
    const isRetry = !!retry.rows[0];
    let candidates;
    if (isRetry) {
        batchId = retry.rows[0].id.trim();
        attempt = retry.rows[0].attempts + 1;
        candidates = (await c.query(
            `SELECT id, thread_id FROM agent_inbox WHERE batch_id = $1 AND acked_at IS NULL ORDER BY id`,
            [batchId]
        )).rows;
    } else {
        candidates = (await c.query(
            `SELECT id, thread_id, reason, created_at, (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS db_now_ms
             FROM agent_inbox
             WHERE session_id = $1 AND batch_id IS NULL AND acked_at IS NULL
             ORDER BY id LIMIT $2`,
            [sessionId, MAX_BATCH]
        )).rows;
        // Measure the window on the database clock that stamped created_at, not the API's
        if (!lurkBatchReady(candidates, candidates[0]?.db_now_ms)) return null;
        batchId = generateUlid();
        attempt = 1;
    }

    // A CANCEL or DONE closes a thread under an exclusive lock on its binding and
    // acknowledges that thread's unclaimed rows. Hold a shared lock on the bindings
    // these rows belong to, then read the rows again: whatever a concurrent close
    // acknowledged before we got the lock is gone, and a close that comes later waits
    // for this claim and then finds (and flags) the run.
    const threadIds = [...new Set(candidates.filter((r: any) => r.thread_id).map((r: any) => r.thread_id.trim()))];
    if (threadIds.length > 0) {
        await c.query(`SELECT 1 FROM agent_session_threads WHERE thread_id = ANY($1) FOR SHARE`, [threadIds]);
    }
    const rows = candidates.length === 0 ? [] : (await c.query(
        `SELECT * FROM agent_inbox
         WHERE id = ANY($1) AND acked_at IS NULL AND ${isRetry ? 'batch_id = $2' : 'batch_id IS NULL'}
         ORDER BY id`,
        isRetry ? [candidates.map((r: any) => r.id), batchId] : [candidates.map((r: any) => r.id)]
    )).rows;
    // A retry keeps its batch's key; a new batch's key comes from the rows it actually took
    const deliveryKey: string = isRetry ? retry.rows[0].delivery_key : deliveryKeyFor(rows.map((r: any) => r.id.trim()));

    // 4. Recheck each row; rows that fail are acknowledged without work
    const subscription = session.auth_mode !== 'api_key';
    const planOwnerId: string | null = session.plan_owner_id?.trim() ?? null;
    const ownerBotsOn = subscriptionWakesOf(session.subscription_wakes) === 'owner_bots';
    const kept = await recheckRows(c, channelId, rows, subscription
        ? { startedByOwner: !!session.started_by_owner, planOwnerId, ownerBots: ownerBotsOn }
        : null, ownerBotsOn);
    // Turning lurk off invalidates pending passive work, including retry batches.
    for (let i = kept.length - 1; i >= 0; i--) {
        if (kept[i].row.reason === 'lurk' && !session.lurk_mode) kept.splice(i, 1);
    }
    const dropped = rows.filter((r: any) => !kept.some(k => k.row.id === r.id));
    if (dropped.length > 0) {
        await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE id = ANY($1)`, [dropped.map((r: any) => r.id)]);
    }
    if (kept.length === 0) {
        if (isRetry) {
            await c.query(`UPDATE agent_batches SET status = 'dropped', finished_at = NOW() WHERE id = $1`, [batchId]);
        }
        // Work dropped only because someone other than the plan owner started this session
        if (subscription && !session.started_by_owner && rows.some((r: any) => r.reason !== 'lurk')) {
            // The session's starter is the blocker for everyone, the plan owner included: say so and how to fix it
            const named = planOwnerId
                ? (await c.query('SELECT id, username FROM users WHERE id = ANY($1)', [[planOwnerId, session.started_by?.trim() ?? planOwnerId]])).rows : [];
            const nameOf = (id: string | null | undefined) => { const u = named.find((x: any) => x.id.trim() === id?.trim()); return u ? displayName(u.username) : null; };
            notices.push(await postNotice(c, channelId, session.auth_mode === 'siwc' || !planOwnerId
                ? planNotice(session.profile_name, session.auth_mode, !!planOwnerId)
                : startedByNotice(session.profile_name, nameOf(planOwnerId) ?? 'the owner', nameOf(session.started_by))));
        }
        return null;
    }

    // A budget per person (lib/person-budget.ts): the run is booked to the person who set this work going, decided
    // from the rows the run will take (after the recheck, so a dropped row neither picks the person nor holds the
    // session). When that person's budget is used up, or the agent's model has no price for them, nothing is
    // started: the kept messages stay in the inbox and go out at a later claim once there is room (the owner raised
    // or reset the budget, or the month turned); rows the recheck dropped are acknowledged as usual. The notice is
    // posted for messages that arrived since the last one, not on every poll, and a held session is tried after
    // the others (claimNext's order).
    const keptIds = kept.map(k => k.row.id);
    const bookedTo = await personOfBatch(c, sessionId, keptIds);
    const refused = await budgetRefusal(c, host.serverId, bookedTo, { adapter: session.adapter, model: session.model ?? null });
    if (refused && bookedTo) {
        const fresh = session.budget_held_at === null || (await c.query(
            `SELECT 1 FROM agent_inbox WHERE id = ANY($1::char(26)[]) AND created_at > $2 LIMIT 1`, [keptIds, session.budget_held_at])).rows.length > 0;
        if (fresh) {
            const who = displayName((await c.query(`SELECT username FROM users WHERE id = $1`, [bookedTo])).rows[0]?.username ?? 'that person');
            notices.push(...await postSessionNotice(c, channelId, session.thread_id?.trim() ?? null, budgetNotice(session.profile_name, who, refused)));
            await c.query(`UPDATE agent_sessions SET budget_held_at = NOW() WHERE id = $1`, [sessionId]);
        }
        return null;
    }
    if (session.budget_held_at !== null) await c.query(`UPDATE agent_sessions SET budget_held_at = NULL WHERE id = $1`, [sessionId]);

    // Profiles with run approval: the owner approves each wake on a card first
    let ownerApproved = false; let takeApproval = false;
    if (session.run_approval) {
        const first = kept.find(k => k.entry.content)?.entry;
        const preview = first ? `${first.authorName ?? 'notice'}: ${first.content}` : null;
        const gate = await runApprovalGate(c, { id: sessionId, server_id: session.server_id, channel_id: channelId, profile_name: session.profile_name },
            batchId, isRetry, preview, notices);
        if (gate === 'waiting') return null;
        ownerApproved = true; takeApproval = gate === 'approved';
    }

    // 5. Reserve the wake, create the batch (if new) and the run
    if (isRetry) {
        await c.query(`UPDATE agent_batches SET status = 'running', attempts = $2 WHERE id = $1`, [batchId, attempt]);
    } else {
        await c.query(
            `INSERT INTO agent_batches (id, session_id, delivery_key, attempts, status) VALUES ($1, $2, $3, 1, 'running')`,
            [batchId, sessionId, deliveryKey]
        );
        await c.query(
            `UPDATE agent_inbox SET batch_id = $1 WHERE id = ANY($2) AND batch_id IS NULL`,
            [batchId, rows.map((r: any) => r.id)]
        );
    }
    await c.query(`UPDATE agent_sessions SET wakes_used = wakes_used + 1 WHERE id = $1`, [sessionId]);
    if (takeApproval) await consumeRunApproval(c, sessionId, batchId);

    const timeLimit = limitOf(session.run_timeout_sec);
    const wakeLimit = limitOf(session.wake_budget), tokenLimit = limitOf(session.token_budget);
    const runId = generateUlid();
    const claimToken = 'rt_' + randomBytes(32).toString('hex');
    const lease = await c.query(
        `INSERT INTO agent_runs (id, batch_id, session_id, host_id, claim_token_hash, attempt, profile_generation, lease_until, timeout_sec, booked_to)
         VALUES ($1, $2, $3, $4, $5, $6, $7, NOW() + make_interval(secs => $8), $9, $10)
         RETURNING lease_until`,
        [runId, batchId, sessionId, host.id, hashClaimToken(claimToken), attempt, session.generation, LEASE_SECONDS, timeLimit, bookedTo]
    );

    const grantedTools = await takeGrants(c, sessionId, batchId, runId);
    const channelProject = await readProject(c, channelId);
    // Plan-owned profiles take project context from their plan owner only (provider-terms.ts)
    const wakeProject = subscription ? await ownerAuthoredProject(c, channelId, channelProject, planOwnerId) : channelProject;
    const project = claimProject(wakeProject, session.project_version_seen ?? null, !session.native_session_id);
    if (project) await c.query(`UPDATE agent_runs SET project_version = $2 WHERE id = $1`, [runId, project.version]);

    notices.push(await sessionUpdate(c, sessionId, true));
    return {
        run: {
            id: runId, claimToken, attempt, deliveryKey,
            leaseSeconds: LEASE_SECONDS, leaseUntil: new Date(lease.rows[0].lease_until).toISOString(),
            heartbeatSeconds: HEARTBEAT_SECONDS, timeLimitSeconds: timeLimit,
            timeoutSeconds: Math.min(timeLimit ?? LEGACY_HOST_MAX_SECONDS, LEGACY_HOST_MAX_SECONDS), grantedTools, ownerApproved,
        },
        session: {
            id: sessionId, channelId, channelName: session.channel_name,
            nativeSessionId: session.native_session_id ?? null, summary: session.summary ?? null,
            wakesUsed: session.wakes_used + 1, tokensUsed: Number(session.tokens_used),
            wakeLimit, tokenLimit, wakeBudget: wakeLimit ?? 0, tokenBudget: tokenLimit ?? 0, wokeFromSleep,
            lurkMode: session.lurk_mode ?? null, startedByOwner: !!session.started_by_owner,
            threadId: session.thread_id?.trim() ?? null, parentSessionId: session.parent_session_id?.trim() ?? null,
            scope: session.task_title != null ? { kind: 'task', title: session.task_title }
                : session.parent_session_id ? { kind: 'subtask', title: session.title ?? 'Subtask' } : null,
        },
        profile: {
            id: session.profile_id.trim(), name: session.profile_name, botId, adapter: session.adapter,
            authMode: session.auth_mode === 'siwc' ? 'siwc' : subscription ? 'subscription' : 'api_key', runApproval: !!session.run_approval,
            planOwnerId: subscription ? planOwnerId : null,
            model: session.model ?? null, effort: session.effort ?? null, workdirAlias: session.workdir_alias,
            toolPresets: session.tool_presets ?? [], allowedTools: session.allowed_tools ?? [],
            // The owner's "Show live output" switch (docs/live-output.md); older hosts ignore it
            liveOutput: session.show_live_output !== false,
        },
        project,
        // Lurk runs only read along; they never get a verify step
        verify: kept.every(k => k.entry.reason === 'lurk') ? null : channelProject.verify,
        inbox: kept.map(k => k.entry),
        handoffs: await claimHandoffs(c, sessionId, kept.map(k => k.entry.messageId),
            [...new Set(kept.map(k => k.entry.threadId).filter((t): t is string => !!t))]),
    };
}

/**
 * The same checks the per-wake claim runs on a batch (claimSession steps 1 and 4), for rows about to be pushed to a live-terminal
 * session: the bot may still act in the channel, and each row still passes `recheckRows` with this session's terms (plan owner,
 * started_by, owner-bot authority, strict author for handoffs and protocol, an open handoff offer). Rows that fail are acknowledged,
 * and the same notice the claim posts goes out when a subscription session's starter is the blocker. Returns what may be pushed.
 */
export async function recheckLiveRows(c: PoolClient, sessionId: string, rowIds: string[], notices: Notice[]) {
    const session = (await c.query(
        `SELECT s.id, s.bot_id, s.channel_id, s.server_id, s.started_by, p.name AS profile_name, ${WAKE_AUTH_SQL} AS auth_mode,
                ${PLAN_OWNER_SQL} AS plan_owner_id, (s.started_by IS NOT NULL AND s.started_by = ${PLAN_OWNER_SQL}) AS started_by_owner, srv.subscription_wakes
         FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id JOIN servers srv ON srv.id = s.server_id
         WHERE s.id = $1 AND s.state = 'live' AND s.live_mode FOR SHARE OF s`, [sessionId])).rows[0];
    if (!session || rowIds.length === 0) return [];
    const channelId = session.channel_id.trim();
    const rows = (await c.query(`SELECT * FROM agent_inbox WHERE id = ANY($1) AND acked_at IS NULL ORDER BY id`, [rowIds])).rows;
    if (!await botCanAct(c, session.bot_id.trim(), channelId)) {
        await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE id = ANY($1)`, [rows.map((r: any) => r.id)]);
        return [];
    }
    const subscription = session.auth_mode !== 'api_key';
    const planOwnerId: string | null = session.plan_owner_id?.trim() ?? null;
    const ownerBotsOn = subscriptionWakesOf(session.subscription_wakes) === 'owner_bots';
    const kept = await recheckRows(c, channelId, rows, subscription
        ? { startedByOwner: !!session.started_by_owner, planOwnerId, ownerBots: ownerBotsOn }
        : null, ownerBotsOn);
    const dropped = rows.filter((r: any) => !kept.some(k => k.row.id === r.id));
    if (dropped.length > 0) await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE id = ANY($1)`, [dropped.map((r: any) => r.id)]);
    if (kept.length === 0 && subscription && !session.started_by_owner && rows.some((r: any) => r.reason !== 'lurk')) {
        const named = planOwnerId
            ? (await c.query('SELECT id, username FROM users WHERE id = ANY($1)', [[planOwnerId, session.started_by?.trim() ?? planOwnerId]])).rows : [];
        const nameOf = (id: string | null | undefined) => { const u = named.find((x: any) => x.id.trim() === id?.trim()); return u ? displayName(u.username) : null; };
        notices.push(await postNotice(c, channelId, session.auth_mode === 'siwc' || !planOwnerId
            ? planNotice(session.profile_name, session.auth_mode, !!planOwnerId)
            : startedByNotice(session.profile_name, nameOf(planOwnerId) ?? 'the owner', nameOf(session.started_by))));
    }
    return kept;
}

/** Not paused, the bot and its owner active, and the bot still has access to the channel. */
export async function botCanAct(c: PoolClient, botId: string, channelId: string): Promise<boolean> {
    const row = await c.query(
        `SELECT 1 FROM users u
         JOIN users o ON o.id = u.bot_owner_id
         JOIN bot_channel_access bca ON bca.bot_id = u.id AND bca.channel_id = $2
         WHERE u.id = $1 AND u.bot = true AND u.bot_paused_at IS NULL
           AND u.account_status = 'active' AND o.account_status = 'active'`,
        [botId, channelId]
    );
    return row.rows.length > 0;
}

/**
 * #361 at claim time, for a hand-off or protocol wake by a bot on a plan-owned profile: the bot
 * has a live hosted session in the channel the plan owner started, on a profile only that plan
 * owner can wake (not api_key), and the post was made with that run's own token (the agent
 * host's or box's); or a live terminal session
 * there on the post's token (`tokenId`), not mixed, that is a live personal or invite token the
 * plan owner made for their own bot.
 */
async function strictAuthorOk(c: PoolClient, botId: string, tokenId: string | null, channelId: string, owner: string): Promise<boolean> {
    const row = await c.query(
        `SELECT 1 FROM agent_sessions s
         LEFT JOIN agent_profiles p ON p.id = s.profile_id
         JOIN servers srv ON srv.id = s.server_id
         WHERE s.bot_id = $1 AND s.channel_id = $3 AND s.state = 'live'
           -- A hosted author: its own run's post (agent host or box token) on a profile only this plan's owner can wake
           AND ((s.kind = 'hosted' AND s.started_by = $4 AND ${WAKE_AUTH_SQL} <> 'api_key' AND ${PLAN_OWNER_SQL} = $4
                 AND EXISTS (SELECT 1 FROM bot_tokens ht WHERE ht.id = $2::char(26) AND ht.bot_id = $1 AND ht.revoked_at IS NULL
                             AND ht.purpose IN ('host', 'box')))
                OR (s.kind = 'terminal' AND NOT s.token_mixed AND $2::char(26) IS NOT NULL AND s.token_id = $2
                    AND EXISTS (SELECT 1 FROM bot_tokens t JOIN users u ON u.id = t.bot_id
                                WHERE t.id = $2 AND t.bot_id = $1 AND t.revoked_at IS NULL AND t.purpose IN ('personal', 'invite')
                                  AND t.created_by = $4 AND u.bot_owner_id = $4)))
         LIMIT 1`,
        [botId, tokenId, channelId, owner]
    );
    return row.rows.length > 0;
}

/**
 * `terms` is set for a plan-owned profile (provider-terms.ts): only the plan owner's own
 * messages, the plan owner's commands, and hand-offs inside a session they started count; with
 * `ownerBots` (subscription_wakes 'owner_bots') also every wake from the plan owner's own bots.
 * The checks are rerun here with the post's token (agent_inbox.author_token_id): ownerBotOf for
 * owner bots (a revoked token, a session someone else started since, or a terminal that became
 * mixed drops the wake), and #361 (strictAuthorOk) for hand-offs and protocol messages, which
 * after a switch to owner_only is the only rule left.
 */
async function recheckRows(c: PoolClient, channelId: string, rows: any[],
                           terms: { startedByOwner: boolean; planOwnerId: string | null; ownerBots: boolean } | null = null,
                           ownerBotsOn = false) {
    if (rows.length === 0) return [];
    const msgs = await c.query(
        `SELECT m.id, m.thread_id, m.author_id, m.content, m.created_at, m.author_could_direct, m.deleted_at,
                u.username, u.bot AS author_bot, u.bot_owner_id AS author_bot_owner,
                (u.bot_paused_at IS NULL AND u.account_status = 'active') AS author_active, m.system_event,
                -- A handoff offer card (src/lib/handoffs.ts) wakes its recipient while the offer is open,
                -- and still on a retry after the recipient accepted it in the failed attempt
                EXISTS (SELECT 1 FROM agent_handoffs h WHERE h.message_id = m.id
                        AND (h.status = 'accepted' OR (h.status = 'pending' AND h.expires_at > clock_timestamp()))) AS handoff_open
         FROM messages m LEFT JOIN users u ON u.id = m.author_id
         WHERE m.id = ANY($1)`,
        [rows.map(r => r.message_id)]
    );
    const byId = new Map<string, any>(msgs.rows.map((m: any) => [m.id.trim(), m]));
    const authorities = await readAuthorities(c, channelId, msgs.rows);

    const threadIds = [...new Set(rows.filter(r => r.thread_id).map(r => r.thread_id.trim()))];
    const openThreads = new Set<string>();
    if (threadIds.length > 0) {
        const open = await c.query(
            `SELECT thread_id FROM agent_session_threads WHERE thread_id = ANY($1) AND state = 'open'`,
            [threadIds]
        );
        for (const t of open.rows) openThreads.add(t.thread_id.trim());
    }

    const kept: Array<{ row: any; entry: ClaimResult['inbox'][number] }> = [];
    const ownerBots = new Map<string, boolean>();
    for (const row of rows) {
        const m = byId.get(row.message_id.trim());
        if (!m || m.deleted_at) continue;
        const authority = authorities.get(m.id.trim()) ?? null;
        const tokenId: string | null = row.author_token_id?.trim() ?? null;
        // The plan owner's own bot (owner bots): counts as them without can_direct, while active and unpaused
        let ownerBot = false;
        if (terms?.ownerBots && terms.planOwnerId && m.author_bot && m.author_active && m.author_bot_owner?.trim() === terms.planOwnerId) {
            const key = `${m.author_id.trim()}:${tokenId}`;
            if (!ownerBots.has(key)) ownerBots.set(key, await ownerBotOf(c, { botId: m.author_id.trim(), tokenId, channelId }) === terms.planOwnerId);
            ownerBot = ownerBots.get(key)!;
        } else if (!terms && ownerBotsOn && row.reason === 'direct' && !authority && m.author_bot && m.author_active && m.author_bot_owner) {
            // An agent anyone who can direct may wake: the owner's own bot has its owner's authority for the post
            // (owner-bot-authority.ts): counted as theirs, on a personal token they made, its switch on, and the owner could
            // direct here. Rechecked now (revoked token, switch off, owner demoted since the post). Direct rows only.
            // The post keeps its own stamp (no [OWNER]).
            const key = `${m.author_id.trim()}:${tokenId}`;
            if (!ownerBots.has(key)) {
                const person = await ownerBotOf(c, { botId: m.author_id.trim(), tokenId, channelId });
                ownerBots.set(key, !!person && await actsAsOwner(c, { botId: m.author_id.trim(), tokenId, personId: person })
                    && await stampAuthority(c, channelId, person, false));
            }
            ownerBot = ownerBots.get(key)!;
        }
        if (row.reason === 'direct' && !authority && !ownerBot) continue;
        // A session notice from /start or /resume: no author, valid while the session is live
        if (row.reason === 'command' && m.author_id) continue;
        const offer = row.reason === 'handoff' && m.system_event === 'agent_handoff';
        if (offer && !m.handoff_open) continue;
        if (!offer && (row.reason === 'handoff' || row.reason === 'protocol') && (!row.thread_id || !openThreads.has(row.thread_id.trim()))) continue;
        // A subtask's brief or summary: written by the server for a session it delegated, from an agent
        if (row.reason === 'delegate' && !m.author_bot) continue;
        if (terms) {
            if (!terms.startedByOwner || !terms.planOwnerId) continue;
            if (row.reason === 'direct' || row.reason === 'lurk') {
                // The plan owner's own message, with authority; or their own bot's (owner bots)
                if (m.author_bot ? !ownerBot : (!authority || m.author_id?.trim() !== terms.planOwnerId)) continue;
            }
            if ((row.reason === 'handoff' || row.reason === 'protocol') && !m.author_bot) continue;
            // A hand-off card is rechecked when it is accepted (handoffs.ts planRefusal)
            if ((row.reason === 'handoff' || row.reason === 'protocol') && !offer && !ownerBot
                && !await strictAuthorOk(c, m.author_id.trim(), tokenId, channelId, terms.planOwnerId)) continue;
        }
        kept.push({
            row,
            entry: {
                messageId: m.id.trim(),
                threadId: row.thread_id?.trim() ?? null,
                reason: row.reason,
                authorId: m.author_id?.trim() ?? null,
                authorName: m.username ?? null,
                authorBot: !!m.author_bot,
                authority,
                content: m.content,
                createdAt: new Date(m.created_at).toISOString(),
                // ownerBot: the plan-owner check at the host (checkTerms). ownerBotDirect: the prompt tag, direct rows only
                ...(terms || ownerBot ? { ownerBot } : {}),
                ...(ownerBot && !authority && row.reason === 'direct' ? { ownerBotDirect: true } : {}),
            },
        });
    }
    return kept;
}
