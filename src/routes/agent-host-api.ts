import { FastifyInstance, FastifyRequest } from 'fastify';
import { noticePathList } from '../lib/file-reservations';
import { applyBatch, endRunStream, STREAM_LIMITS, type WireEvent } from '../lib/run-stream';
import { claimNext, complete, fail, hashClaimToken, heartbeat, liveToolRequest, openToolRequest, postNotice, HostRevokedError, type Notice } from '../lib/agent-runs';
import { deniedToolsSchema, LIVE_WAIT_MAX_SECONDS, LIVE_WAIT_MIN_SECONDS, MAX_DETAIL, TOOL_RULE } from '../lib/agent-permissions';
import { checkpointSchema } from '../lib/agent-checkpoints';
import { attachProjectDocs, verificationSchema } from '../lib/channel-projects';
import { storage } from '../lib/storage';
import { config } from '../config';
import { SESSION_COMMAND_HOLDS_SQL } from '../lib/session-commands';
import { usageSchema } from '../lib/agent-usage';
import type { Pool, PoolClient } from 'pg';
import { LENGTH_ID_SCHEMA } from './shared';
import { profileFields } from './agent-profile-fields';

/**
 * The routes an agent host calls with its own token (/agent-hosts/@me/*): report profiles, claim
 * work, heartbeat, stream, complete, fail. The owner's routes are in agent-hosts.ts.
 */

/** Queue system notices written by a host call for broadcast after the response. */
function queueNotices(request: FastifyRequest, notices: Notice[]) {
    if (notices.length === 0) return;
    request.pendingEvents ??= [];
    for (const n of notices) {
        request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
    }
}

/** The run is over: drop its live-output tail and tell the channel's viewers to remove the block. */
async function endStream(request: FastifyRequest, db: Pool | PoolClient, runId: string) {
    endRunStream(runId);
    const r = await db.query(`SELECT s.channel_id, s.id AS session_id FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id WHERE r.id = $1`, [runId]);
    if (!r.rows[0]) return;
    const channelId = r.rows[0].channel_id.trim();
    request.pendingEvents ??= [];
    request.pendingEvents.push({ room: `channel:${channelId}`, event: 'AgentRunStreamEnd', data: { channelId, sessionId: r.rows[0].session_id.trim(), runId } });
}

/** Host routes don't use the per-request transaction: commit it now and give the client back. */
async function releaseRequestClient(request: FastifyRequest) {
    const client = request.dbClient;
    if (!client) return;
    request.dbClient = null;
    try {
        await client.query('COMMIT');
        request.txCommitted = true;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        request.txCommitted = false;
        request.txFailure = err;
        client.release(err instanceof Error ? err : true);
        throw err;
    }
    client.release();
}

export async function agentHostApiRoutes(app: FastifyInstance) {
    // POST /agent-hosts/@me/profiles → 200 { updated: [name], unknown: [name] }
    // At start the host reports how each profile's CLI is signed in: its own account login
    // ('subscription') or an API key from an environment variable (only the NAME is sent).
    // The server applies the subscription rule from this (src/lib/provider-terms.ts).
    app.post('/agent-hosts/@me/profiles', {
        schema: { body: { type: 'object', required: ['profiles'], additionalProperties: false, properties: {
            profiles: { type: 'array', maxItems: 100, items: { type: 'object', required: ['name', 'adapter', 'authMode', 'runApproval'], additionalProperties: false, properties: {
                name: profileFields.name,
                adapter: profileFields.adapter,
                authMode: { type: 'string', enum: ['subscription', 'api_key', 'siwc'] },
                apiKeyEnv: { type: ['string', 'null'], pattern: '^[A-Z][A-Z0-9_]{0,63}$' },
                runApproval: { type: 'boolean' },
                // A box image built without this agent's CLI (box/agora-optional-cli): why
                cliMissing: { anyOf: [{ type: 'null' }, { type: 'object', required: ['code', 'detail'], additionalProperties: false, properties: {
                    code: { type: 'string', enum: ['download_unavailable', 'download_failed'] }, detail: { type: 'string', maxLength: 200 } } }] },
            } } },
        } } },
    }, async (request, reply) => {
        const host = request.agentHost!, db = request.dbClient!;
        const updated: string[] = []; const unknown: string[] = [];
        // A box's host token is readable by the agent in that box (docs/agent-boxes.md §3.2), so
        // a box never sets its own auth: the owner chose it when creating the box. A report that
        // differs is refused; a matching one only records that the host checked in.
        const kind = (await db.query(`SELECT kind FROM agent_hosts WHERE id = $1`, [host.id])).rows[0]?.kind;
        if (kind === 'box') {
            for (const p of (request.body as any).profiles as Array<{ name: string; adapter: string; authMode: string; apiKeyEnv?: string | null; runApproval: boolean; cliMissing?: { code: string; detail: string } | null }>) {
                const row = (await db.query(
                    `SELECT id, auth_mode, api_key_env, run_approval FROM agent_profiles WHERE host_id = $1 AND server_id = $2 AND name = $3 AND adapter = $4`,
                    [host.id, host.serverId, p.name, p.adapter]
                )).rows[0];
                if (!row) { unknown.push(p.name); continue; }
                const same = row.auth_mode === p.authMode && (row.api_key_env ?? null) === (p.authMode === 'api_key' ? p.apiKeyEnv ?? null : null) && row.run_approval === p.runApproval;
                if (!same) return reply.status(409).send({ error: 'box_auth_is_owner_set' });
                await db.query(`UPDATE agent_profiles SET auth_reported_at = NOW() WHERE id = $1`, [row.id]);
                await db.query(`UPDATE agent_boxes SET cli_missing_code = $2, cli_missing_detail = $3 WHERE profile_id = $1 AND deleted_at IS NULL`,
                    [row.id, p.cliMissing?.code ?? null, p.cliMissing?.detail ?? null]);
                updated.push(p.name);
            }
            return reply.send({ updated, unknown });
        }
        for (const p of (request.body as any).profiles as Array<{ name: string; adapter: string; authMode: string; apiKeyEnv?: string | null; runApproval: boolean }>) {
            if (p.authMode === 'api_key' && !p.apiKeyEnv) return reply.status(400).send({ error: 'apiKeyEnv is required for api_key' });
            // Sign in with ChatGPT drives Codex app-server (docs/codex-chatgpt-plan.md)
            if (p.authMode === 'siwc' && p.adapter !== 'codex') return reply.status(400).send({ error: 'siwc is only for codex profiles' });
            // A Devin account is its holder's own (docs/provider-terms.md "Devin"): no API key mode
            if (p.adapter === 'devin' && p.authMode !== 'subscription') return reply.status(400).send({ error: 'devin runs only on the owner\'s own Devin login' });
            const row = await db.query(
                `UPDATE agent_profiles SET auth_mode = $4, api_key_env = $5, run_approval = $6, auth_reported_at = NOW()
                 WHERE host_id = $1 AND server_id = $2 AND name = $3 AND adapter = $7 RETURNING id`,
                [host.id, host.serverId, p.name, p.authMode, p.authMode === 'api_key' ? p.apiKeyEnv : null, p.runApproval, p.adapter]
            );
            (row.rows.length ? updated : unknown).push(p.name);
        }
        return reply.send({ updated, unknown });
    });

    // GET /agent-hosts/@me/live → { enabled }: does any agent of this host run in live terminal mode? A box's host opens
    // its live socket only when it does (docs/planning/live-terminals.md); it asks again now and then while it does not.
    app.get('/agent-hosts/@me/live', async (request, reply) => {
        const host = request.agentHost!;
        const row = await request.dbClient!.query(`SELECT 1 FROM agent_profiles WHERE host_id = $1 AND session_mode = 'live' LIMIT 1`, [host.id]);
        return reply.send({ enabled: row.rows.length > 0 });
    });
    app.post('/agent-hosts/@me/workspaces/reconcile', {
        schema: { body: { type: 'object', required: ['sessionIds'], properties: {
            sessionIds: { type: 'array', maxItems: 100, items: LENGTH_ID_SCHEMA },
        } } },
    }, async (request, reply) => {
        const host = request.agentHost!;
        const rows = await request.dbClient!.query(`SELECT s.id FROM agent_sessions s
            JOIN agent_profiles p ON p.id = s.profile_id
            WHERE s.id = ANY($1) AND s.server_id = $2 AND s.state = 'ended'
            AND (p.host_id = $3 OR EXISTS (SELECT 1 FROM agent_runs owned WHERE owned.session_id = s.id AND owned.host_id = $3))
            AND NOT EXISTS (SELECT 1 FROM agent_runs r WHERE r.session_id = s.id AND r.status = 'claimed')
            AND NOT EXISTS (SELECT 1 FROM agent_workspace_commands c WHERE c.session_id=s.id AND c.status IN ('queued','claimed') AND c.action <> 'commit_check')
            AND NOT EXISTS (${SESSION_COMMAND_HOLDS_SQL('s.id')})`,
            [(request.body as any).sessionIds, host.serverId, host.id]);
        return reply.send(rows.rows.map(r => r.id.trim()));
    });
    app.post('/agent-hosts/@me/workspaces/warning', {
        schema: { body: { type: 'object', required: ['sessionId', 'paths'], properties: {
            sessionId: LENGTH_ID_SCHEMA, paths: { type: 'array', minItems: 1, maxItems: 10000, items: { type: 'string', minLength: 1, maxLength: 4096 } },
        } } },
    }, async (request, reply) => {
        const host = request.agentHost!, db = request.dbClient!, b = request.body as any;
        const rows = await db.query(`SELECT s.channel_id FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id
            WHERE s.id = $1 AND s.server_id = $2 AND s.state = 'ended'
            AND (p.host_id = $3 OR EXISTS (SELECT 1 FROM agent_runs owned WHERE owned.session_id = s.id AND owned.host_id = $3))`, [b.sessionId, host.serverId, host.id]);
        if (!rows.rows[0]) return reply.status(404).send({ error: 'unknown_ended_session' });
        const notice = await postNotice(db, rows.rows[0].channel_id.trim(),
            `Kept worktree for ended session ${b.sessionId}: uncommitted files:\n${noticePathList(b.paths, '\n')}`);
        queueNotices(request, [notice]);
        return reply.send({ ok: true });
    });

    // GET /agent-hosts/@me/runs/next?wait=0..25 → 200 claim | 204
    app.get('/agent-hosts/@me/runs/next', {
        schema: { querystring: { type: 'object', properties: { wait: { type: 'integer', minimum: 0, maximum: 25 } } } },
    }, async (request, reply) => {
        const host = request.agentHost!;
        const wait = (request.query as any).wait ?? 0;
        await releaseRequestClient(request);

        const deadline = Date.now() + wait * 1000;
        const notices: Notice[] = [];
        for (;;) {
            let claim;
            try {
                claim = await claimNext(app.db, host, notices);
            } catch (err) {
                // Revoked while the long poll was waiting: the host must stop
                if (err instanceof HostRevokedError) return reply.status(401).send({ error: 'Invalid host token' });
                throw err;
            }
            if (claim) {
                // Pinned file text, read after the claim committed (src/lib/channel-projects.ts)
                await attachProjectDocs({ db: app.db, store: storage, encryptionKey: config.encryptionKey }, claim);
                queueNotices(request, notices);
                return reply.status(200).send(claim);
            }
            if (Date.now() >= deadline || request.raw.destroyed) break;
            await new Promise(r => setTimeout(r, Math.min(1000, Math.max(0, deadline - Date.now()))));
        }
        queueNotices(request, notices);
        return reply.status(204).send();
    });

    const claimBody = { claimToken: { type: 'string', minLength: 10, maxLength: 200 } } as const;

    // POST /agent-hosts/@me/runs/:runId/heartbeat → 200 { cancel, leaseUntil? | reason? }
    app.post('/agent-hosts/@me/runs/:runId/heartbeat', {
        schema: { body: { type: 'object', required: ['claimToken'], properties: { ...claimBody, tokensUsed: { type: ['integer', 'null'], minimum: 0, maximum: 9007199254740991 }, usage: usageSchema,
            // What an ACP run is doing now (agora-host src/acp/session.ts); relayed live, not stored
            progress: { type: 'object', additionalProperties: false, required: ['step', 'toolCalls'], properties: {
                step: { type: ['string', 'null'], maxLength: 200 },
                toolCalls: { type: 'integer', minimum: 0, maximum: 1000000 },
                planDone: { type: ['integer', 'null'], minimum: 0, maximum: 10000 },
                planTotal: { type: ['integer', 'null'], minimum: 0, maximum: 10000 },
            } } } } },
    }, async (request, reply) => {
        await releaseRequestClient(request);
        const notices: Notice[] = [];
        const { runId } = request.params as any;
        const body = request.body as any;
        const r = await heartbeat(app.db, request.agentHost!, runId, body.claimToken, notices, body.tokensUsed, body.progress, body.usage);
        queueNotices(request, notices);
        if (r.status === 200 && (r.body as any).cancel) await endStream(request, app.db, runId);
        return reply.status(r.status).send(r.body);
    });

    // POST /agent-hosts/@me/runs/:runId/stream → 200 { ok, enabled } (live output, docs/live-output.md)
    // A short request with a small batch of the run's text deltas and step events. Authorized as the
    // heartbeat is (this host, this claim, run still claimed), read without locks: a stream batch must
    // never queue behind the run's own transaction. Nothing is stored; the tail lives in memory and the
    // batch is emitted to the run's channel room only.
    app.post('/agent-hosts/@me/runs/:runId/stream', {
        bodyLimit: 128 * 1024,
        schema: { body: { type: 'object', required: ['claimToken', 'events'], additionalProperties: false, properties: {
            ...claimBody,
            events: { type: 'array', minItems: 1, maxItems: STREAM_LIMITS.maxEvents, items: { oneOf: [
                { type: 'object', required: ['type', 'message', 'delta'], additionalProperties: false, properties: {
                    type: { const: 'text' }, message: { type: 'string', minLength: 1, maxLength: 64 },
                    delta: { type: 'string', minLength: 1, maxLength: STREAM_LIMITS.maxDelta } } },
                { type: 'object', required: ['type', 'step', 'state'], additionalProperties: false, properties: {
                    type: { const: 'step' }, step: { type: 'string', minLength: 1, maxLength: 64 },
                    state: { enum: ['start', 'ok', 'failed'] }, tool: { type: 'string', maxLength: 40 },
                    label: { type: 'string', maxLength: STREAM_LIMITS.maxLabel } } },
            ] } },
        } } },
    }, async (request, reply) => {
        const host = request.agentHost!;
        await releaseRequestClient(request);
        const { runId } = request.params as any;
        const body = request.body as { claimToken: string; events: WireEvent[] };
        const r = await app.db.query(
            `SELECT r.status, r.claim_token_hash, (r.lease_until <= NOW()) AS lease_over, s.id AS session_id, s.channel_id,
                    COALESCE(s.thread_id, (SELECT MIN(i.thread_id) FROM agent_inbox i WHERE i.batch_id = r.batch_id
                        HAVING COUNT(*) = COUNT(i.thread_id) AND COUNT(DISTINCT i.thread_id) = 1)) AS thread_id,
                    p.name AS profile_name, p.show_live_output
             FROM agent_runs r JOIN agent_sessions s ON s.id = r.session_id JOIN agent_profiles p ON p.id = s.profile_id
             WHERE r.id = $1 AND r.host_id = $2 AND s.server_id = $3`,
            [runId, host.id, host.serverId]
        );
        const run = r.rows[0];
        if (!run) return reply.status(404).send({ error: 'not_found' });
        if (run.claim_token_hash !== hashClaimToken(body.claimToken)) return reply.status(409).send({ error: 'stale_claim' });
        if (run.status !== 'claimed') return reply.status(409).send({ error: run.status === 'expired' ? 'lease_expired' : 'already_finished', status: run.status });
        if (run.lease_over) return reply.status(409).send({ error: 'lease_expired' });
        // The owner turned "Show live output" off: say so, so the host stops sending
        if (run.show_live_output === false) return reply.send({ ok: true, enabled: false });
        const channelId = run.channel_id.trim();
        const sessionId = run.session_id.trim();
        const { seq, events } = applyBatch(runId, { channelId, sessionId, threadId: run.thread_id?.trim() ?? null, profile: run.profile_name }, body.events);
        if (events.length) {
            request.pendingEvents ??= [];
            request.pendingEvents.push({ room: `channel:${channelId}`, event: 'AgentRunStream', data: {
                channelId, sessionId, runId, threadId: run.thread_id?.trim() ?? null, profile: run.profile_name, seq, events } });
        }
        return reply.send({ ok: true, enabled: true });
    });

    // POST /agent-hosts/@me/runs/:runId/tool-requests → 200 { id, status }
    // A running Codex turn holds one approval request until its card is decided (#93)
    app.post('/agent-hosts/@me/runs/:runId/tool-requests', {
        schema: { body: { type: 'object', required: ['claimToken', 'tool', 'requestKey', 'waitSeconds'], additionalProperties: false, properties: {
            ...claimBody,
            tool: { type: 'string', maxLength: 310, pattern: TOOL_RULE },
            // The host's hash of thread, turn, item and request id: binds the card to one request
            requestKey: { type: 'string', pattern: '^[0-9a-f]{64}$' },
            waitSeconds: { type: 'integer', minimum: LIVE_WAIT_MIN_SECONDS, maximum: LIVE_WAIT_MAX_SECONDS },
            // The whole command the card shows (the host declines a longer one rather than truncate it)
            detail: { type: ['string', 'null'], maxLength: MAX_DETAIL },
            cwd: { type: ['string', 'null'], maxLength: 4096 },
        } } },
    }, async (request, reply) => {
        await releaseRequestClient(request);
        const notices: Notice[] = [];
        const { runId } = request.params as any;
        const r = await openToolRequest(app.db, request.agentHost!, runId, request.body as any, notices);
        queueNotices(request, notices);
        return reply.status(r.status).send(r.body);
    });

    // POST /agent-hosts/@me/runs/:runId/tool-requests/:requestId → 200 { status }
    // Poll a live request's decision; `close` ends the wait (timeout, request resolved, run stopping)
    app.post('/agent-hosts/@me/runs/:runId/tool-requests/:requestId', {
        schema: {
            params: { type: 'object', properties: { runId: { type: 'string' }, requestId: { type: 'string', minLength: 26, maxLength: 26 } } },
            body: { type: 'object', required: ['claimToken'], additionalProperties: false, properties: {
                ...claimBody, close: { type: 'string', enum: ['timeout', 'resolved', 'stopped'] },
            } },
        },
    }, async (request, reply) => {
        await releaseRequestClient(request);
        const notices: Notice[] = [];
        const { runId, requestId } = request.params as any;
        const r = await liveToolRequest(app.db, request.agentHost!, runId, requestId, request.body as any, notices);
        queueNotices(request, notices);
        return reply.status(r.status).send(r.body);
    });

    // POST /agent-hosts/@me/runs/:runId/complete → 200 { ok, cancelled?, repeated? }
    app.post('/agent-hosts/@me/runs/:runId/complete', {
        schema: {
            body: {
                type: 'object', required: ['claimToken'],
                properties: {
                    ...claimBody,
                    nativeSessionId: { type: ['string', 'null'], maxLength: 128 },
                    tokensUsed: { type: ['integer', 'null'], minimum: 0, maximum: 9007199254740991 },
                    // The same tokens by model and kind, from a host that reports them (lib/agent-usage.ts)
                    usage: usageSchema,
                    // Same limit as agora-host's result parser
                    summary: { type: ['string', 'null'], maxLength: 16000 },
                    branch: { type: 'string', pattern: '^agora/[a-z0-9][a-z0-9_-]{0,31}/[0-9A-HJKMNP-TV-Z]{26}$' },
                    baseSha: { type: 'string', pattern: '^([0-9a-f]{40}|[0-9a-f]{64})$' },
                    headSha: { type: 'string', pattern: '^([0-9a-f]{40}|[0-9a-f]{64})$' },
                    changedPaths: { type: 'array', maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 4096 } },
                    deniedTools: deniedToolsSchema,
                    checkpoint: checkpointSchema,
                    verification: verificationSchema,
                },
            },
        },
    }, async (request, reply) => {
        await releaseRequestClient(request);
        const notices: Notice[] = [];
        const { runId } = request.params as any;
        const r = await complete(app.db, request.agentHost!, runId, request.body as any, notices);
        queueNotices(request, notices);
        if (r.status === 200) await endStream(request, app.db, runId);
        return reply.status(r.status).send(r.body);
    });

    // POST /agent-hosts/@me/runs/:runId/fail → 200 { ok, repeated? }
    app.post('/agent-hosts/@me/runs/:runId/fail', {
        schema: {
            body: {
                type: 'object', required: ['claimToken', 'error'],
                properties: {
                    ...claimBody,
                    error: { type: 'string', minLength: 1, maxLength: 64 },
                    message: { type: 'string', maxLength: 2000 },
                    tokensUsed: { type: ['integer', 'null'], minimum: 0, maximum: 9007199254740991 },
                    // The same tokens by model and kind, from a host that reports them (lib/agent-usage.ts)
                    usage: usageSchema,
                    retryable: { type: 'boolean' },
                    changedPaths: { type: 'array', maxItems: 1000, items: { type: 'string', minLength: 1, maxLength: 4096 } },
                    deniedTools: deniedToolsSchema,
                    checkpoint: checkpointSchema,
                    verification: verificationSchema,
                    // error 'rate_limited': the session sleeps until resetAt (#87)
                    rateLimit: { type: 'object', additionalProperties: false, properties: { resetAt: { type: ['string', 'null'], maxLength: 40 } } },
                },
            },
        },
    }, async (request, reply) => {
        await releaseRequestClient(request);
        const notices: Notice[] = [];
        const { runId } = request.params as any;
        const r = await fail(app.db, request.agentHost!, runId, request.body as any, notices);
        queueNotices(request, notices);
        if (r.status === 200) await endStream(request, app.db, runId);
        return reply.status(r.status).send(r.body);
    });
}
