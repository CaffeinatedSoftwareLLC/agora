import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { Worker, DelayedError, type Job, type ConnectionOptions } from 'bullmq';
import { buildContainerSpec } from './container-spec';
import type { SandboxDocker, RunOutcome } from './docker';
import type { RunLimits } from './limits';
import type { BridgedEvent } from '../lib/event-bridge';
import { checkFailureTripwire, submitterStopReason, type StopReason } from './tripwires';

/**
 * Sandbox runner (WBS 3.2). Consumes `{ runId }` jobs from the `runtime` queue,
 * re-checks the run is cleared to execute, mints a per-run token, runs the code in a
 * fresh hardened container, records the outcome, and revokes the token.
 *
 * The runner never interprets run code; it only passes it into the container.
 */

export const RUNTIME_QUEUE = 'runtime';

export interface RunnerConfig {
    image: string;
    network: string;
    runtime: 'runsc' | 'runc';
    capUrl: string;
    perServerConcurrency: number;
    /** How long to wait before retrying a run whose server is at capacity. */
    capacityRetryMs: number;
    /** How often to check whether the submitting bot was paused while a run executes. */
    stopPollMs?: number;
    /** This install's name (AGORA_INSTANCE); labels its run containers. */
    instance?: string;
    /** Name of the gateway container on the sandbox network (a Compose replica suffix may follow); defaults to `<instance>-<capUrl hostname>`. */
    capContainer?: string;
}

/**
 * The gateway's sandbox-network IP, for the run's /etc/hosts. Under runsc, Docker's
 * embedded DNS doesn't work (gVisor doesn't apply its NAT rules), so a run can only
 * reach the gateway this way; failing here gives a clear error instead of a
 * "fetch failed" inside the run. Under runc (dev) Docker's DNS works, so a missing
 * gateway or a failed lookup is not fatal.
 */
async function resolveGatewayIp(sandbox: SandboxDocker, config: RunnerConfig): Promise<string | undefined> {
    const host = new URL(config.capUrl).hostname;
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return undefined;
    // Compose names it <project>-cap-gateway-<n>, and the project is the install (#209)
    const name = config.capContainer ?? `${config.instance ?? 'agora'}-${host}`;
    let ip: string | null = null;
    try {
        ip = await sandbox.gatewayAddress(config.network, name);
    } catch (err) {
        if (config.runtime === 'runsc') throw err;
    }
    if (!ip && config.runtime === 'runsc') {
        throw new Error(`Capability gateway container "${name}" was not found on the "${config.network}" network`);
    }
    return ip ?? undefined;
}

export interface RunnerDeps {
    db: Pool;
    sandbox: SandboxDocker;
    config: RunnerConfig;
    log?: { info: (...a: unknown[]) => void; warn: (...a: unknown[]) => void; error: (...a: unknown[]) => void };
    /** Called after a run reaches a terminal state (the API posts results to the thread). */
    onFinished?: (runId: string, status: FinalStatus | 'denied') => Promise<void>;
    /** Publishes Socket.IO events (tripwire notices) through the event bridge. */
    publish?: (events: BridgedEvent[]) => Promise<void>;
}

export type FinalStatus = 'succeeded' | 'failed' | 'timeout' | 'killed' | 'error';
export type ProcessResult = { kind: 'ran'; status: FinalStatus } | { kind: 'skipped'; reason: string } | { kind: 'deferred' };

export function hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
}

export function redact(text: string, secrets: string[]): string {
    let out = text;
    for (const s of secrets) if (s) out = out.split(s).join('[REDACTED]');
    return out;
}

export function statusFor(outcome: RunOutcome, stopReason: StopReason | null = null): { status: FinalStatus; error: string | null } {
    if (outcome.stopped) {
        return { status: 'killed', error: stopReason === 'inactive'
            ? 'Run stopped because the submitting bot or its owner is no longer active'
            : 'Run stopped because the submitting bot was paused' };
    }
    if (outcome.timedOut) return { status: 'timeout', error: 'Run exceeded its time limit' };
    if (outcome.oomKilled) return { status: 'killed', error: 'Run exceeded its memory limit' };
    if (outcome.exitCode === 0) return { status: 'succeeded', error: null };
    return { status: 'failed', error: null };
}

/**
 * Atomically move a cleared run from `queued` to `running`, respecting the per-server
 * concurrency limit. Returns null if the run isn't claimable (wrong state, not
 * approved), 'full' if the server is at capacity, 'paused' if the submitting bot is
 * paused, or 'inactive' if it or its owner is not active (the run is then denied).
 */
async function claimRun(db: Pool, runId: string, perServer: number): Promise<any | null | 'full' | 'paused' | 'inactive'> {
    const client = await db.connect();
    try {
        await client.query('BEGIN');
        const peek = await client.query('SELECT server_id FROM exec_runs WHERE id = $1', [runId]);
        if (peek.rows.length === 0) { await client.query('ROLLBACK'); return null; }
        const serverId = peek.rows[0].server_id.trim();

        // Serialize claims per server so the running count can't race
        await client.query("SELECT pg_advisory_xact_lock(hashtext('agora:runtime:' || $1))", [serverId]);
        const running = await client.query(
            "SELECT COUNT(*)::int AS n FROM exec_runs WHERE server_id = $1 AND status = 'running'",
            [serverId]
        );
        if (running.rows[0].n >= perServer) { await client.query('ROLLBACK'); return 'full'; }

        // A bot paused after its run was queued or approved (manually or by a tripwire) doesn't get
        // to run it, nor does one that is no longer active, whose owner isn't, or whose runtime
        // or channel access was revoked (a missing owner fails closed)
        const refused = await client.query(
            `UPDATE exec_runs r SET status = 'denied', finished_at = NOW(),
                 error = CASE WHEN u.bot_paused_at IS NOT NULL THEN 'The submitting bot is paused'
                              WHEN u.runtime_access = 'none' THEN 'Runtime access for this bot was revoked'
                              WHEN r.channel_id IS NOT NULL AND NOT EXISTS (
                                  SELECT 1 FROM bot_channel_access bca WHERE bca.bot_id = r.submitted_by AND bca.channel_id = r.channel_id
                              ) THEN 'The submitting bot no longer has access to this channel'
                              ELSE 'The submitting bot or its owner is not active' END
             FROM users u LEFT JOIN users o ON o.id = u.bot_owner_id
             WHERE r.id = $1 AND r.status = 'queued' AND u.id = r.submitted_by
               AND (u.bot_paused_at IS NOT NULL
                    OR u.account_status <> 'active'
                    OR o.account_status IS DISTINCT FROM 'active'
                    OR u.runtime_access = 'none'
                    OR (r.channel_id IS NOT NULL AND NOT EXISTS (
                        SELECT 1 FROM bot_channel_access bca WHERE bca.bot_id = r.submitted_by AND bca.channel_id = r.channel_id
                    )))
             RETURNING r.id, u.bot_paused_at IS NOT NULL AS paused`,
            [runId]
        );
        if (refused.rows.length > 0) { await client.query('COMMIT'); return refused.rows[0].paused ? 'paused' : 'inactive'; }

        // Defense in depth (T8): only runs the gate cleared, and approved if approval was required
        const claimed = await client.query(
            `UPDATE exec_runs SET status = 'running', started_at = NOW()
             WHERE id = $1 AND status = 'queued' AND code IS NOT NULL
               AND (gate_decision = 'auto_run' OR (gate_decision = 'needs_approval' AND approved_at IS NOT NULL))
             RETURNING *`,
            [runId]
        );
        await client.query('COMMIT');
        return claimed.rows[0] ?? null;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }
}

export async function processRun(deps: RunnerDeps, runId: string): Promise<ProcessResult> {
    const { db, sandbox, config } = deps;

    const run = await claimRun(db, runId, config.perServerConcurrency);
    if (run === 'full') return { kind: 'deferred' };
    if (run === 'paused' || run === 'inactive') {
        await deps.onFinished?.(runId, 'denied').catch(e => deps.log?.error({ err: e, runId }, 'onFinished hook failed'));
        return { kind: 'skipped', reason: run === 'paused' ? 'bot paused' : 'bot or owner inactive' };
    }
    if (!run) {
        deps.log?.warn({ runId }, 'Run is not claimable (not queued or not cleared by the gate); skipping');
        return { kind: 'skipped', reason: 'not claimable' };
    }

    const limits = run.limits as RunLimits;
    const token = `art_${randomBytes(32).toString('base64url')}`;
    const serverId = run.server_id.trim();

    let final: { status: FinalStatus; error: string | null };
    let outcome: RunOutcome | null = null;
    let stopReason: StopReason | null = null;
    try {
        await db.query(
            `INSERT INTO exec_run_tokens (token_hash, run_id, server_id, capabilities, expires_at)
             VALUES ($1, $2, $3, $4, NOW() + ($5 || ' milliseconds')::interval + INTERVAL '30 seconds')`,
            [hashToken(token), runId, serverId, run.requested_capabilities ?? [], String(limits.wallClockMs)]
        );

        const spec = buildContainerSpec({
            runId,
            serverId,
            image: config.image,
            network: config.network,
            runtime: config.runtime,
            code: run.code,
            runToken: token,
            capUrl: config.capUrl,
            limits,
            instance: config.instance,
            gatewayIp: await resolveGatewayIp(sandbox, config),
        });

        outcome = await sandbox.run(spec, {
            timeoutMs: limits.wallClockMs,
            outputBytes: limits.outputBytes,
            onStarted: async (containerId) => {
                await db.query('UPDATE exec_runs SET container_id = $1 WHERE id = $2', [containerId, runId]);
            },
            shouldStop: async () => (stopReason = await submitterStopReason(db, runId)) !== null,
            stopPollMs: config.stopPollMs,
        });
        final = statusFor(outcome, stopReason);
    } catch (err) {
        deps.log?.error({ err, runId }, 'Sandbox run failed to execute');
        final = { status: 'error', error: err instanceof Error ? err.message : String(err) };
    } finally {
        await db.query('UPDATE exec_run_tokens SET revoked_at = NOW() WHERE run_id = $1 AND revoked_at IS NULL', [runId])
            .catch(e => deps.log?.error({ err: e, runId }, 'Failed to revoke run token'));
    }

    const truncNote = (truncated: boolean) => (truncated ? '\n[output truncated]' : '');
    await db.query(
        `UPDATE exec_runs
         SET status = $1, error = $2, exit_code = $3, stdout_tail = $4, stderr_tail = $5, finished_at = NOW()
         WHERE id = $6`,
        [
            final.status,
            final.error,
            outcome?.exitCode ?? null,
            outcome ? redact(outcome.stdout, [token]) + truncNote(outcome.stdoutTruncated) : null,
            outcome ? redact(outcome.stderr, [token]) + truncNote(outcome.stderrTruncated) : null,
            runId,
        ]
    );

    await deps.onFinished?.(runId, final.status).catch(e => deps.log?.error({ err: e, runId }, 'onFinished hook failed'));

    // Tripwire (3.8): repeated failures pause the bot; posted after the result card
    if (final.status === 'failed' || final.status === 'timeout') {
        try {
            const trip = await checkFailureTripwire(db, runId);
            if (trip.events.length) await deps.publish?.(trip.events);
        } catch (e) {
            deps.log?.error({ err: e, runId }, 'Failure tripwire check failed');
        }
    }
    return { kind: 'ran', status: final.status };
}

/**
 * On startup, before reconcileInterruptedRuns: the run IDs whose containers may still exist.
 * A run is 'running' before its container is created, so a crash leaves it in that state; a
 * finished run whose removal failed has a container_id and a recent finished_at. The runner
 * removes these by name, since it can't list containers (#126, removeRunContainers).
 */
export async function runContainerCandidates(db: Pool, lookbackHours = 24): Promise<string[]> {
    const res = await db.query(
        `SELECT id FROM exec_runs
         WHERE status = 'running'
            OR (container_id IS NOT NULL AND finished_at > NOW() - ($1 || ' hours')::interval)`,
        [String(lookbackHours)]
    );
    return res.rows.map(r => String(r.id).trim());
}

/** On startup: runs left 'running' by a crashed runner can't be resumed. */
export async function reconcileInterruptedRuns(db: Pool): Promise<number> {
    const res = await db.query(
        `UPDATE exec_runs SET status = 'error', error = 'Runner restarted while the run was in progress', finished_at = NOW()
         WHERE status = 'running' RETURNING id`
    );
    await db.query(
        `UPDATE exec_run_tokens SET revoked_at = NOW()
         WHERE revoked_at IS NULL AND run_id = ANY($1)`,
        [res.rows.map(r => r.id)]
    );
    return res.rowCount ?? 0;
}

export function startRunnerWorker(deps: RunnerDeps, connection: ConnectionOptions, instanceConcurrency: number): Worker {
    return new Worker(RUNTIME_QUEUE, async (job: Job<{ runId: string }>, token?: string) => {
        const result = await processRun(deps, job.data.runId);
        if (result.kind === 'deferred') {
            // Server at capacity: retry later without consuming an attempt
            await job.moveToDelayed(Date.now() + deps.config.capacityRetryMs, token);
            throw new DelayedError();
        }
        return result;
    }, { connection, concurrency: instanceConcurrency });
}
