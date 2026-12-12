import type { Pool, PoolClient } from 'pg';
import { duration, expireLiveRequests, fileDeniedTools, hostStatus, openLiveRequest, sleepUntil } from './agent-permissions';
import { hostRefusalNotice, SIWC_ERRORS } from './provider-terms';
import { recordCheckpoint, type CheckpointReport } from './agent-checkpoints';
import { onRunFinished } from './receipts';
import { verificationNotice, type VerificationReport } from './channel-projects';
import { reportSubtask } from './agent-subtasks';
import { limitOf } from './agent-budget-notice';
import { notifySession } from './notifications';
import { bookRunUsage, readUsage } from './agent-usage';
import { hashClaimToken, inTx, LEASE_SECONDS, postNotice, sessionUpdate, type Host, type Notice } from './agent-run-core';
import { botCanAct } from './agent-run-claim';
import { enforceTokenBudget, exhaustedTokenBudget, shelveForBudget, shelveForCredit } from './agent-run-limits';

// The pieces other files import from here live in the agent-run-* files next to this one.
export { HostRevokedError, hashClaimToken, postNotice, postSessionNotice, sessionUpdate, threadReplyCounted } from './agent-run-core';
export type { Notice } from './agent-run-core';
export { claimNext, recheckLiveRows } from './agent-run-claim';
export type { ClaimResult } from './agent-run-claim';
export { budgetRemaining, limitReached, MAX_SUBTASK_DEPTH } from './agent-run-limits';

/**
 * Runs: an agent host claims a batch of inbox rows, runs the agent, and reports back
 * (docs/planning/agent-sessions-wbs.md, "Host wire contract").
 *
 * These functions run their own short transactions on the pool: host routes release the
 * per-request transaction first, so a long poll never holds a pooled connection open. They
 * run as the table owner and scope every query to the host's own server and profiles.
 */

export const MAX_ATTEMPTS = 3;

/** What an ACP run reports with its heartbeats; the step is the agent's own text. */
export interface RunProgress { step: string | null; toolCalls: number; planDone?: number | null; planTotal?: number | null }

// ─── Heartbeat, complete, fail ───

export type RunCheck =
    | { ok: true; run: any }
    | { ok: false; status: number; body: any };

/**
 * Load a run for a host call and apply the fencing rules, in the contract's order. Locks the
 * run row. `finished` says which terminal status a repeat of this call may find.
 */
export async function checkRun(c: PoolClient, host: Host, runId: string, claimToken: string, finished: 'succeeded' | 'failed' | null,
                        notices: Notice[], lockProfile = false): Promise<RunCheck> {
    // Lock order, everywhere: profile → session → run → batch → inbox. Commands, claims and
    // the sweeper lock the session first too, so /end and a completion can't deadlock, and a
    // profile edit (profile, then its sessions) can't interleave with a completion's
    // generation check.
    const meta = await c.query(
        `SELECT r.session_id, s.profile_id FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id
         WHERE r.id = $1 AND r.host_id = $2 AND s.server_id = $3`,
        [runId, host.id, host.serverId]
    );
    if (!meta.rows[0]) return { ok: false, status: 404, body: { error: 'not_found' } };
    if (lockProfile) await c.query(`SELECT 1 FROM agent_profiles WHERE id = $1 FOR SHARE`, [meta.rows[0].profile_id]);
    await c.query(`SELECT 1 FROM agent_sessions WHERE id = $1 FOR UPDATE`, [meta.rows[0].session_id]);

    const r = await c.query(
        `SELECT r.*, (r.lease_until <= NOW()) AS lease_over
         FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id
         WHERE r.id = $1 AND r.host_id = $2 AND s.server_id = $3
         FOR UPDATE OF r`,
        [runId, host.id, host.serverId]
    );
    const run = r.rows[0];
    if (!run) return { ok: false, status: 404, body: { error: 'not_found' } };
    if (run.claim_token_hash !== hashClaimToken(claimToken)) return { ok: false, status: 409, body: { error: 'stale_claim' } };

    if (run.status !== 'claimed') {
        if (finished && run.status === finished) return { ok: false, status: 200, body: { ok: true, repeated: true } };
        if (run.status === 'expired') return { ok: false, status: 409, body: { error: 'lease_expired' } };
        return { ok: false, status: 409, body: { error: 'already_finished', status: run.status } };
    }
    if (run.lease_over) {
        await expireRun(c, run, notices);
        return { ok: false, status: 409, body: { error: 'lease_expired' } };
    }
    return { ok: true, run };
}

export async function heartbeat(pool: Pool, host: Host, runId: string, claimToken: string, notices: Notice[], tokensUsed?: number | null, progress?: RunProgress, usage?: unknown) {
    return inTx(pool, async c => {
        const check = await checkRun(c, host, runId, claimToken, null, notices);
        if (!check.ok) return { status: check.status, body: check.body };
        const run = check.run;
        await chargeUsage(c, run, tokensUsed, usage);
        await enforceTokenBudget(c, run.session_id.trim(), notices);

        const reason = await cancelReason(c, run);
        if (reason) return { status: 200, body: { cancel: true, reason } };

        const lease = await c.query(
            `UPDATE agent_runs SET lease_until = NOW() + make_interval(secs => $2) WHERE id = $1 RETURNING lease_until`,
            [runId, LEASE_SECONDS]
        );
        if (progress) {
            // Live only: the channel shows it next to "is working…"; nothing is stored
            const s = await c.query(`SELECT channel_id FROM agent_sessions WHERE id = $1`, [run.session_id]);
            const channelId = s.rows[0]?.channel_id?.trim();
            if (channelId) notices.push({ channelId, eventName: 'AgentRunProgress', event: {
                channelId, sessionId: run.session_id.trim(), runId: run.id.trim(), step: cleanStep(progress.step),
                toolCalls: progress.toolCalls, planDone: progress.planDone ?? null, planTotal: progress.planTotal ?? null,
            } });
        }
        return { status: 200, body: { cancel: false, leaseUntil: new Date(lease.rows[0].lease_until).toISOString() } };
    });
}

/**
 * A running turn's approval request (#93): post its card, or report the one already posted
 * for this key. The host waits for the decision with liveToolRequest().
 */
export async function openToolRequest(pool: Pool, host: Host, runId: string, body: { claimToken: string; tool: string; requestKey: string; waitSeconds: number; detail?: string | null; cwd?: string | null },
                                      notices: Notice[]) {
    return inTx(pool, async c => {
        const check = await checkRun(c, host, runId, body.claimToken, null, notices);
        if (!check.ok) return { status: check.status, body: check.body };
        // A stopped, shelved, ended, paused or locked-out session waits on nothing
        if (await cancelReason(c, check.run)) {
            await expireLiveRequests(c, { runId }, 'stopped', notices);
            return { status: 200, body: { id: null, status: 'cancelled' } };
        }
        return { status: 200, body: await openLiveRequest(c, check.run, body, notices) };
    });
}

/** The decision on a live request; `close` ends the wait, expiring it if still undecided. */
export async function liveToolRequest(pool: Pool, host: Host, runId: string, requestId: string, body: { claimToken: string; close?: 'timeout' | 'resolved' | 'stopped' },
                                      notices: Notice[]) {
    return inTx(pool, async c => {
        const check = await checkRun(c, host, runId, body.claimToken, null, notices);
        if (!check.ok) return { status: check.status, body: check.body };
        // Session is locked by checkRun, so a decision can't interleave (lock order: session → request)
        const r = await c.query(`SELECT status FROM agent_tool_requests WHERE id = $1 AND run_id = $2 AND request_key IS NOT NULL FOR UPDATE`, [requestId, runId]);
        if (!r.rows[0]) return { status: 404, body: { error: 'not_found' } };
        // Once the run must stop, nothing it waited on may run, even a decision made before the
        // stop that the host hasn't read yet
        if (await cancelReason(c, check.run)) {
            await expireLiveRequests(c, { runId }, 'stopped', notices);
            return { status: 200, body: { status: 'cancelled' } };
        }
        if (body.close && r.rows[0].status === 'waiting') {
            await expireLiveRequests(c, { runId, requestId }, body.close, notices);
            return { status: 200, body: { status: 'expired' } };
        }
        return { status: 200, body: { status: hostStatus(r.rows[0].status) } };
    });
}

/** The step is agent-controlled text: drop control, format and line-separator characters before broadcast. */
export function cleanStep(step: string | null | undefined): string | null {
    if (typeof step !== 'string') return null;
    return step.replace(/[\p{Cc}\p{Cf}\u2028\u2029]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 200) || null;
}

/** Why the host must stop this run, or null. */
export async function cancelReason(c: PoolClient, run: any): Promise<string | null> {
    if (run.cancel_requested) return run.cancel_reason ?? 'ended';
    const s = await c.query(
        `SELECT s.state, s.channel_id, s.bot_id FROM agent_sessions s WHERE s.id = $1`,
        [run.session_id]
    );
    const session = s.rows[0];
    if (!session) return 'ended';
    if (session.state === 'shelved') return 'shelved';
    if (session.state !== 'live') return 'ended';
    const bot = await c.query(`SELECT bot_paused_at FROM users WHERE id = $1`, [session.bot_id]);
    if (bot.rows[0]?.bot_paused_at) return 'paused';
    if (!await botCanAct(c, session.bot_id.trim(), session.channel_id.trim())) return 'access_lost';
    return null;
}

export interface CompleteBody { checkpoint?: CheckpointReport; claimToken: string; nativeSessionId?: string | null; tokensUsed?: number | null; usage?: unknown; summary?: string | null; changedPaths?: string[]; branch?: string; baseSha?: string; headSha?: string; deniedTools?: string[]; verification?: VerificationReport }

export async function complete(pool: Pool, host: Host, runId: string, body: CompleteBody, notices: Notice[]) {
    return inTx(pool, async c => {
        const check = await checkRun(c, host, runId, body.claimToken, 'succeeded', notices, true);
        if (!check.ok) return { status: check.status, body: check.body };
        const run = check.run;
        const hasBranch = body.branch !== undefined || body.baseSha !== undefined || body.headSha !== undefined;
        if (hasBranch && (!/^agora\/[a-z0-9][a-z0-9_-]{0,31}\/[0-9A-HJKMNP-TV-Z]{26}$/.test(body.branch ?? '')
            || !body.branch?.endsWith(`/${run.session_id.trim()}`)
            || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.baseSha ?? '')
            || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(body.headSha ?? ''))) return { status: 400, body: { error: 'invalid_workspace_report' } };
        if (!await recordCheckpoint(c,run,body.checkpoint,notices)) return { status:400,body:{error:'invalid_checkpoint_binding'} };
        const tokens = await chargeUsage(c, run, body.tokensUsed, body.usage);

        await c.query(
            `UPDATE agent_runs SET status = 'succeeded', finished_at = NOW(), tokens_used = $2,
                    native_session_id = $3, summary = $4, changed_paths = $5, branch = $6, base_sha = $7, head_sha = $8
             WHERE id = $1`,
            [runId, tokens, body.nativeSessionId ?? null, body.summary ?? null, [...new Set(body.changedPaths ?? [])], body.branch ?? null, body.baseSha ?? null, body.headSha ?? null]
        );
        await expireLiveRequests(c, { runId }, 'stopped', notices);
        await fileDeniedTools(c, run, body.deniedTools, notices);
        await recordVerification(c, run, body.verification, notices);
        // A subtask's summary is posted back to its parent for it, so it needn't post anything itself
        const subtask = (await c.query(`SELECT parent_session_id FROM agent_sessions WHERE id = $1`, [run.session_id])).rows[0]?.parent_session_id;
        const posted = await c.query(`SELECT 1 FROM messages m JOIN agent_sessions s ON s.bot_id = m.author_id
            WHERE s.id = $1 AND m.channel_id = s.channel_id AND m.created_at >= $2 LIMIT 1`, [run.session_id, run.created_at]);
        const addressed = await c.query(`SELECT 1 FROM agent_inbox WHERE batch_id = $1 AND reason <> 'lurk' AND acked_at IS NULL LIMIT 1`, [run.batch_id]);
        if (!subtask && !posted.rows.length && addressed.rows.length > 0) {
            await c.query(`UPDATE agent_runs SET error = 'nothing_posted' WHERE id = $1`, [runId]);
            const name = await c.query(`SELECT p.name, s.channel_id FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [run.session_id]);
            notices.push(await postNotice(c, name.rows[0].channel_id.trim(), `${name.rows[0].name} finished without posting a reply. The run may be blocked; check its permissions or wake it again.`));
            await notifySession(c, run.session_id, 'blocked');
        }
        await c.query(`UPDATE agent_batches SET status = 'done', finished_at = NOW() WHERE id = $1`, [run.batch_id]);
        await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE batch_id = $1 AND acked_at IS NULL`, [run.batch_id]);

        // A run claimed before an incompatible profile edit must not restore an old session ID
        const s = await c.query(
            `UPDATE agent_sessions s SET
                native_session_id = CASE WHEN $2::text IS NOT NULL AND p.generation = $4 THEN $2 ELSE s.native_session_id END,
                summary = COALESCE($3, s.summary),
                branch = CASE WHEN p.generation = $4 THEN COALESCE($5, s.branch) ELSE s.branch END,
                base_sha = CASE WHEN p.generation = $4 THEN COALESCE($6, s.base_sha) ELSE s.base_sha END,
                head_sha = CASE WHEN p.generation = $4 THEN COALESCE($7, s.head_sha) ELSE s.head_sha END,
                project_version_seen = COALESCE($8, s.project_version_seen),
                last_active_at = NOW()
             FROM agent_profiles p
             WHERE s.id = $1 AND p.id = s.profile_id
             RETURNING s.state, s.tokens_used, s.channel_id, COALESCE(s.token_budget, p.token_budget) AS token_budget, p.name AS profile_name`,
            [run.session_id, body.nativeSessionId ?? null, body.summary ?? null, run.profile_generation, body.branch ?? null, body.baseSha ?? null, body.headSha ?? null,
             run.project_version ?? null]
        );
        const session = s.rows[0];
        // A finished subtask: its summary goes back to the parent and the child is shelved as done
        const reported = !!subtask && !run.cancel_requested && session?.state === 'live'
            && await reportSubtask(c, run.session_id.trim(), body.summary ?? null, notices);
        notices.push(await sessionUpdate(c, run.session_id, false));
        // Claims posted from this run are graded against its result (src/lib/receipts.ts)
        notices.push(...await onRunFinished(c, runId));
        const exhausted = session && session.state === 'live' && !reported ? await exhaustedTokenBudget(c, run.session_id.trim()) : null;
        if (exhausted) {
            await shelveForBudget(c, run.session_id.trim(), session.channel_id.trim(), session.profile_name, notices, exhausted);
        }
        return { status: 200, body: run.cancel_requested ? { ok: true, cancelled: true } : { ok: true } };
    });
}

export interface FailBody { checkpoint?: CheckpointReport; claimToken: string; error: string; message?: string; tokensUsed?: number | null; usage?: unknown; retryable?: boolean; changedPaths?: string[]; deniedTools?: string[]; rateLimit?: { resetAt?: string | null }; verification?: VerificationReport }

export async function fail(pool: Pool, host: Host, runId: string, body: FailBody, notices: Notice[]) {
    return inTx(pool, async c => {
        const check = await checkRun(c, host, runId, body.claimToken, 'failed', notices, true);
        if (!check.ok) return { status: check.status, body: check.body };
        const run = check.run;
        if (!await recordCheckpoint(c,run,body.checkpoint,notices)) return { status:400,body:{error:'invalid_checkpoint_binding'} };
        const tokens = await chargeUsage(c, run, body.tokensUsed, body.usage);

        await c.query(
            `UPDATE agent_runs SET status = 'failed', finished_at = NOW(), tokens_used = $2, error = $3, error_message = $4, changed_paths = $5
             WHERE id = $1`,
            [runId, tokens, body.error.slice(0, 64), body.message?.slice(0, 2000) ?? null, [...new Set(body.changedPaths ?? [])]]
        );
        await enforceTokenBudget(c, run.session_id.trim(), notices);
        await expireLiveRequests(c, { runId }, 'stopped', notices);
        await fileDeniedTools(c, run, body.deniedTools, notices);
        await recordVerification(c, run, body.verification, notices);
        // Out of credit: shelved with its own notice; settleBatch then drops the batch quietly
        if (body.error === 'credit_exhausted') await shelveForCredit(c, run, notices);
        if (body.error === 'rate_limited' && await sleepForRateLimit(c, run, body.rateLimit?.resetAt ?? null, notices)) {
            notices.push(await sessionUpdate(c, run.session_id, false));
            notices.push(...await onRunFinished(c, runId));
            return { status: 200, body: { ok: true, sleeping: true } };
        }
        notices.push(await sessionUpdate(c, run.session_id, false));
        await settleBatch(c, run, !!body.retryable && !run.cancel_requested, body.error, notices);
        // A DONE posted from this run is graded once its batch is settled: a retry keeps it open (src/lib/receipts.ts)
        notices.push(...await onRunFinished(c, runId));
        return { status: 200, body: { ok: true } };
    });
}

/** Keep the host's verify result on the run and post it in the channel (docs/project-context.md). */
async function recordVerification(c: PoolClient, run: any, v: VerificationReport | undefined, notices: Notice[]) {
    if (!v) return;
    await c.query(`UPDATE agent_runs SET verification = $2 WHERE id = $1`, [run.id, JSON.stringify(v)]);
    const s = await c.query(`SELECT s.channel_id, p.name FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`, [run.session_id]);
    notices.push(await postNotice(c, s.rows[0].channel_id.trim(), verificationNotice(s.rows[0].name, v)));
}

/**
 * The notice for a run the host stopped at its run time limit (agora-host `run_timeout`), with
 * the limit the run was claimed with. Every profile's limit, a box's too, is set in Settings → Agents.
 */
export function runTimeoutNotice(profile: string, seconds: number | null): string {
    // No limit on the profile, yet the host stopped the run: an agora-host from Agora 0.4.0 or earlier, which stops every run after a day
    if (seconds === null) return `${profile}'s run was stopped after 24 hours by its agora-host, which is older than this server and cannot run without a time limit; its last wake was dropped. Update agora-host on that machine, then send it again.`;
    const limit = seconds % 60 === 0 ? `${(seconds / 60).toLocaleString('en-US')}-minute` : `${seconds.toLocaleString('en-US')}-second`;
    return `${profile}'s run was stopped by its run time limit (${limit}), and its last wake was dropped. Raise or remove "Time per run" for ${profile} in [Agent settings](/settings/agents), then send it again.`;
}

/**
 * After a failed or expired attempt: retry the batch unchanged, or give it up. Cancelled
 * work and work for sessions that are no longer live is dropped, never retried. A run stopped
 * at its time limit isn't retried either: the same work would hit the same limit again.
 */
async function settleBatch(c: PoolClient, run: any, retryable: boolean, error: string, notices: Notice[]) {
    if (error === 'run_timeout') retryable = false;
    const s = await c.query(
        `SELECT s.state, s.channel_id, p.name AS profile_name, p.auth_mode, p.run_timeout_sec FROM agent_sessions s
         JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`,
        [run.session_id]
    );
    const session = s.rows[0];
    const b = await c.query(`SELECT attempts FROM agent_batches WHERE id = $1`, [run.batch_id]);
    const attempts = b.rows[0]?.attempts ?? MAX_ATTEMPTS;

    if (run.cancel_requested || !session || session.state !== 'live') {
        await c.query(`UPDATE agent_batches SET status = 'dropped', finished_at = NOW() WHERE id = $1`, [run.batch_id]);
        await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE batch_id = $1 AND acked_at IS NULL`, [run.batch_id]);
        return;
    }
    if (retryable && attempts < MAX_ATTEMPTS) {
        await c.query(`UPDATE agent_batches SET status = 'retry' WHERE id = $1`, [run.batch_id]);
        return;
    }
    await c.query(`UPDATE agent_batches SET status = 'failed', finished_at = NOW() WHERE id = $1`, [run.batch_id]);
    await c.query(`UPDATE agent_inbox SET acked_at = NOW() WHERE batch_id = $1 AND acked_at IS NULL`, [run.batch_id]);
    // The host refused the run under the provider-terms rules (agora-host/src/terms.ts)
    const text = error === 'subscription_owner_only' ? hostRefusalNotice(session.profile_name)
        : Object.hasOwn(SIWC_ERRORS, error) ? `${session.profile_name} ${SIWC_ERRORS[error]}`
        : error === 'run_not_approved' ? `${session.profile_name} needs the owner's approval for every run; its host refused a run without one.`
        : error === 'run_timeout' ? runTimeoutNotice(session.profile_name, limitOf(run.timeout_sec ?? session.run_timeout_sec))
        : `${session.profile_name} couldn't handle its last wake after ${attempts} attempt(s): ${error}.`;
    notices.push(await postNotice(c, session.channel_id.trim(), text));
    await notifySession(c, run.session_id, error === 'siwc_usage_limit' ? 'credit' : 'blocked');
}

/**
 * The CLI hit its account's rate limit (#87): the session sleeps until the limit resets and
 * its batch waits, without spending a retry or a wake. Other live sessions of the same
 * profile share the CLI login, so they sleep too (skipping any locked by their own run).
 * Returns false when the session can't sleep (no longer live, or cancelled).
 */
async function sleepForRateLimit(c: PoolClient, run: any, resetAt: string | null, notices: Notice[]): Promise<boolean> {
    const s = await c.query(
        `SELECT s.state, s.channel_id, s.profile_id, p.name AS profile_name FROM agent_sessions s
         JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1`,
        [run.session_id]
    );
    const session = s.rows[0];
    if (run.cancel_requested || !session || session.state !== 'live') return false;
    const until = sleepUntil(resetAt);
    await c.query(`UPDATE agent_sessions SET sleeping_until = $2, wakes_used = GREATEST(wakes_used - 1, 0) WHERE id = $1`, [run.session_id, until]);
    await c.query(`UPDATE agent_batches SET status = 'retry', attempts = GREATEST(attempts - 1, 0) WHERE id = $1`, [run.batch_id]);
    const others = await c.query(
        `UPDATE agent_sessions SET sleeping_until = GREATEST(COALESCE(sleeping_until, $2), $2)
         WHERE id IN (SELECT id FROM agent_sessions WHERE profile_id = $1 AND state = 'live' AND id <> $3 FOR UPDATE SKIP LOCKED)
         RETURNING id`,
        [session.profile_id, until, run.session_id]
    );
    for (const o of others.rows) notices.push(await sessionUpdate(c, o.id, false));
    notices.push(await postNotice(c, session.channel_id.trim(),
        `${session.profile_name} hit its rate limit and is sleeping for about ${duration(until.getTime() - Date.now())} (until ${until.toISOString().slice(11, 16)} UTC). `
        + 'Messages for it are held and delivered together when it wakes.'));
    await notifySession(c, run.session_id, 'credit');
    return true;
}

/** Expire one claimed run whose lease is over. Keep usage already reported by heartbeats. */
async function expireRun(c: PoolClient, run: any, notices: Notice[]) {
    await c.query(
        `UPDATE agent_runs SET status = 'expired', finished_at = NOW() WHERE id = $1 AND status = 'claimed'`,
        [run.id]
    );
    await expireLiveRequests(c, { runId: run.id }, 'stopped', notices);
    notices.push(await sessionUpdate(c, run.session_id, false));
    await settleBatch(c, run, true, 'lease_expired', notices);
    notices.push(...await onRunFinished(c, run.id));
}

/** Sweeper: expire every claimed run past its lease. Returns how many it expired. */
export async function sweepExpiredRuns(pool: Pool, notices: Notice[]): Promise<number> {
    const due = await pool.query(`SELECT id, session_id FROM agent_runs WHERE status = 'claimed' AND lease_until <= NOW()`);
    let n = 0;
    for (const { id, session_id } of due.rows) {
        await inTx(pool, async c => {
            // Same lock order as everywhere else: session, then run
            await c.query(`SELECT 1 FROM agent_sessions WHERE id = $1 FOR UPDATE`, [session_id]);
            const r = await c.query(
                `SELECT * FROM agent_runs WHERE id = $1 AND status = 'claimed' AND lease_until <= NOW() FOR UPDATE`,
                [id]
            );
            if (r.rows[0]) { await expireRun(c, r.rows[0], notices); n++; }
        });
    }
    return n;
}

/**
 * Hosts report cumulative usage for this run. Repeated or older reports never double charge.
 * `split` is the same tokens by model and kind, from a host that reports them; it goes to the
 * usage ledger with the total (lib/agent-usage.ts) and changes nothing about the session's count.
 */
async function chargeUsage(c: PoolClient, run: any, reported?: number | null, split?: unknown): Promise<number | null> {
    const previous = Number(run.tokens_used ?? 0);
    const usage = readUsage(split);
    if (reported == null) {
        if (usage) await bookRunUsage(c, run, run.tokens_used == null ? null : previous, usage);
        return run.tokens_used == null ? null : previous;
    }
    const total = Math.max(previous, reported);
    await bookRunUsage(c, run, total, usage);
    await c.query('UPDATE agent_runs SET tokens_used = $2 WHERE id = $1', [run.id, total]);
    await c.query('UPDATE agent_sessions SET tokens_used = tokens_used + $2 WHERE id = $1', [run.session_id, total - previous]);
    run.tokens_used = total;
    return total;
}
