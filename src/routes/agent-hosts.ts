import { randomBytes } from 'crypto';
import { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { generateUlid } from '../utils/ulid';
import { hashPassword } from '../auth/passwords';
import { generateBotToken } from '../auth/bot-tokens';
import { isServerOwner } from '../lib/direct-agents';
import { asService } from '../lib/agent-sessions';
import { agentImageRoutes } from './agent-images';
import { agentPlanRoutes } from './agent-plans';
import { boxLive, liveNotSupported } from '../lib/boxes/adapters';
import { limitOf } from '../lib/agent-budget-notice';
import { budgetOf } from '../lib/person-budget';
import { BOX_APPROVER_SQL } from '../lib/boxes/owner';
import { serverSubscriptionWakes, SUBSCRIPTION_WAKES, type SubscriptionWakes } from '../lib/provider-terms';
import type { PoolClient } from 'pg';
import { LENGTH_ID_SCHEMA } from './shared';
import { agentHostApiRoutes } from './agent-host-api';
import { hostModeAck, profileFields } from './agent-profile-fields';

/**
 * Agent hosts and profiles (docs/planning/agent-sessions-wbs.md).
 *
 * Owner routes, with a user's JWT: register and revoke hosts, and manage the profiles that
 * /start uses. Host routes under /agent-hosts/@me/*, with the host's own token (claim work,
 * heartbeat, complete, fail): agent-host-api.ts.
 */

async function requireOwner(request: FastifyRequest, reply: FastifyReply): Promise<string | null> {
    const { serverId } = request.params as any;
    if (!request.userId || request.isBot) {
        reply.status(403).send({ error: 'forbidden' });
        return null;
    }
    if (!await isServerOwner(request.dbClient!, serverId, request.userId)) {
        reply.status(403).send({ error: 'Only the server owner can manage agent hosts and profiles' });
        return null;
    }
    return serverId;
}

function hostJson(r: any) {
    return {
        id: r.id.trim(), name: r.name, createdAt: r.created_at,
        // 'box' hosts belong to boxes (docs/agent-boxes.md); the Hosts list and host pickers show 'machine' ones
        kind: r.kind ?? 'machine', boxId: r.box_id?.trim() ?? null,
        lastSeenAt: r.last_seen_at ?? null, revokedAt: r.revoked_at ?? null,
    };
}

function profileJson(r: any) {
    return {
        id: r.id.trim(), name: r.name, botId: r.bot_id.trim(), hostId: r.host_id.trim(),
        adapter: r.adapter, model: r.model ?? null, effort: r.effort ?? null, workdirAlias: r.workdir_alias, workspaceId: r.workspace_id,
        // The session limits; null: no limit (docs/agent-limits.md)
        wakeBudget: limitOf(r.wake_budget), tokenBudget: limitOf(r.token_budget), runTimeoutSec: limitOf(r.run_timeout_sec),
        generation: r.generation, createdAt: r.created_at, updatedAt: r.updated_at,
        toolPresets: r.tool_presets ?? [], allowedTools: r.allowed_tools ?? [],
        // Reported by the host (provider-terms.ts); 'subscription' until it reports
        authMode: r.auth_mode ?? 'subscription', apiKeyEnv: r.api_key_env ?? null,
        runApproval: !!r.run_approval, authReportedAt: r.auth_reported_at ?? null,
        // 'siwc' only: whose ChatGPT plan it runs on (docs/codex-chatgpt-plan.md)
        planOwnerId: r.plan_owner_id?.trim() ?? null,
        // Host mode (docs/agent-boxes.md §10): the flag drives the owner-only wake rule; `boxed`
        // (the host is a box) is what the UI labels, so a profile is "unboxed" whenever it isn't boxed
        hostMode: !!r.host_mode, boxed: !!r.boxed,
        // "Show live output": the channel sees this agent's text and steps while it runs (docs/live-output.md)
        showLiveOutput: r.show_live_output !== false,
        // "runs": a headless process per wake (token budgets apply); "live": the agent's own interactive CLI in a terminal (docs/planning/live-terminals.md)
        sessionMode: r.session_mode === 'live' ? 'live' : 'runs',
    };
}

/** Profile columns plus `boxed`, for SELECT ... FROM agent_profiles and RETURNING (table owner only). */
const PROFILE_COLS = `*, COALESCE((SELECT h.kind = 'box' FROM agent_hosts h WHERE h.id = agent_profiles.host_id), false) AS boxed`;

/** `hostModeAck` is documented with its schema, in agent-profile-fields.ts. */
const HOST_MODE_ACK_REQUIRED = 'A profile on a machine host runs unboxed; send hostModeAck: true to confirm';

/**
 * opencode's own default model is an OpenCode Zen one, and omp's is whatever its catalog lists
 * first, so an opencode or omp profile names its model (agora-host refuses to run one without).
 * OpenRouter IDs work with or without `openrouter/`.
 */
const OPENCODE_MODEL_REQUIRED = 'An opencode or omp profile needs a model, e.g. qwen/qwen3-coder (an OpenRouter model ID)';
const missingModel = (adapter: string, model: string | null | undefined) => (adapter === 'opencode' || adapter === 'omp') && !model;

/** The bot belongs to this server and the host is this server's and not revoked. */
async function checkRefs(db: PoolClient, serverId: string, botId?: string, hostId?: string): Promise<string | null> {
    if (botId) {
        const bot = await db.query(`SELECT 1 FROM users WHERE id = $1 AND bot = true AND server_id = $2`, [botId, serverId]);
        if (bot.rows.length === 0) return 'Unknown bot';
    }
    if (hostId) {
        // A box's host has exactly its box's profile (docs/agent-boxes.md §3.2)
        const host = await db.query(`SELECT 1 FROM agent_hosts WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL AND kind = 'machine'`, [hostId, serverId]);
        if (host.rows.length === 0) return 'Unknown host';
    }
    return null;
}

const BOX_PROFILE = 'This profile belongs to a box; change it in the box settings';
/** What Settings → Agents may still change on a box's profile: its session limits. */
const BOX_PROFILE_FIELDS: ReadonlySet<string> = new Set(['wakeBudget', 'tokenBudget', 'runTimeoutSec', 'showLiveOutput', 'sessionMode']);
async function isBoxProfile(db: PoolClient, profileId: string): Promise<boolean> {
    return (await db.query(`SELECT 1 FROM agent_boxes WHERE profile_id = $1`, [profileId])).rows.length > 0;
}

export async function agentHostRoutes(app: FastifyInstance) {
    await agentImageRoutes(app);
    await agentPlanRoutes(app);
    // ─── Hosts (owner) ───

    // POST /servers/:serverId/agent-hosts → 201 { host, token } (the token is shown once)
    app.post('/servers/:serverId/agent-hosts', {
        schema: { body: { type: 'object', required: ['name'], properties: { name: { type: 'string', minLength: 1, maxLength: 64 } } } },
    }, async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const { name } = request.body as any;
        const db = request.dbClient!;
        const id = generateUlid();
        const secret = randomBytes(32).toString('hex');
        const secretHash = await hashPassword(secret);
        try {
            const row = await asService(db, () => db.query(
                `INSERT INTO agent_hosts (id, server_id, name, secret_hash, created_by)
                 VALUES ($1, $2, $3, $4, $5) RETURNING *`,
                [id, serverId, name, secretHash, request.userId]
            ));
            return reply.status(201).send({ host: hostJson(row.rows[0]), token: `ah_${id}.${secret}` });
        } catch (err: any) {
            if (err.code === '23505') return reply.status(409).send({ error: 'A host with this name exists' });
            throw err;
        }
    });

    // GET /servers/:serverId/agent-hosts → 200 [host]
    app.get('/servers/:serverId/agent-hosts', async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const db = request.dbClient!;
        const rows = await asService(db, () => db.query(
            `SELECT * FROM agent_hosts WHERE server_id = $1 ORDER BY created_at`, [serverId]
        ));
        return reply.send(rows.rows.map(hostJson));
    });

    // DELETE /servers/:serverId/agent-hosts/:hostId → 204 (revoke; its token stops working at once)
    app.delete('/servers/:serverId/agent-hosts/:hostId', async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const { hostId } = request.params as any;
        const db = request.dbClient!;
        const row = await asService(db, () => db.query(
            // A box's host is revoked with its box (DELETE /boxes/:boxId), not here
            `UPDATE agent_hosts SET revoked_at = NOW() WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL AND kind = 'machine' RETURNING id`,
            [hostId, serverId]
        ));
        if (row.rows.length === 0) return reply.status(404).send({ error: 'Host not found' });
        return reply.status(204).send();
    });

    // ─── Server-wide agent settings ───

    // GET /servers/:serverId/agent-settings → 200 { subscriptionWakes } (any member)
    // subscriptionWakes: who besides the plan owner wakes subscription and siwc agents
    // (src/lib/provider-terms.ts, docs/provider-terms.md): 'owner_bots' (default) or 'owner_only'.
    app.get('/servers/:serverId/agent-settings', async (request, reply) => {
        const { serverId } = request.params as any;
        const db = request.dbClient!;
        const member = await db.query('SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2', [serverId, request.userId]);
        if (member.rows.length === 0) return reply.status(403).send({ error: 'forbidden' });
        return reply.send({ subscriptionWakes: await asService(db, () => serverSubscriptionWakes(db, serverId)) });
    });

    // PATCH /servers/:serverId/agent-settings { subscriptionWakes } → 200 { subscriptionWakes } (owner)
    // Applies from the next message routed and the next claim; audit agent_settings_update.
    app.patch('/servers/:serverId/agent-settings', {
        schema: {
            body: {
                type: 'object', required: ['subscriptionWakes'], additionalProperties: false,
                properties: { subscriptionWakes: { type: 'string', enum: [...SUBSCRIPTION_WAKES] } },
            },
        },
    }, async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const db = request.dbClient!;
        const { subscriptionWakes } = request.body as { subscriptionWakes: SubscriptionWakes };
        const previous = await asService(db, async () => {
            const before = await serverSubscriptionWakes(db, serverId);
            await db.query('UPDATE servers SET subscription_wakes = $2 WHERE id = $1', [serverId, subscriptionWakes]);
            return before;
        });
        if (previous !== subscriptionWakes) {
            await db.query(
                `INSERT INTO audit_log (id, server_id, actor_id, action, target_type, target_id, changes)
                 VALUES ($1, $2, $3, 'agent_settings_update', 'server', $2, $4)`,
                [generateUlid(), serverId, request.userId, JSON.stringify({ subscriptionWakes, previous })]
            );
        }
        return reply.send({ subscriptionWakes });
    });

    // ─── Profiles (owner) ───

    // POST /servers/:serverId/agent-profiles → 201 profile
    app.post('/servers/:serverId/agent-profiles', {
        schema: {
            body: {
                type: 'object',
                required: ['name', 'botId', 'hostId', 'adapter', 'workdirAlias'],
                additionalProperties: false,
                properties: profileFields,
            },
        },
    }, async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const b = request.body as any;
        const db = request.dbClient!;
        if (missingModel(b.adapter, b.model)) return reply.status(400).send({ error: OPENCODE_MODEL_REQUIRED });
        // checkRefs only accepts machine hosts, so every profile made here runs unboxed
        if (b.hostModeAck !== true) return reply.status(400).send({ error: HOST_MODE_ACK_REQUIRED });
        // A duplicate name aborts the INSERT; asService rolls back to its savepoint, so catch outside it
        try {
            const result = await asService(db, async () => {
                // (a profile made here runs on a machine host, never in a box)
                if (b.sessionMode === 'live') return { status: 409, body: liveNotSupported(b.adapter, false) };
                const bad = await checkRefs(db, serverId, b.botId, b.hostId);
                if (bad) return { status: 400, body: { error: bad } };
                const row = await db.query(
                    `INSERT INTO agent_profiles (id, server_id, name, bot_id, host_id, adapter, model, effort, workdir_alias,
                                                 wake_budget, token_budget, run_timeout_sec, created_by, workspace_id, tool_presets, allowed_tools,
                                                 host_mode, host_mode_ack_at, host_mode_ack_by, show_live_output)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14, 'primary'),
                             COALESCE($15, '{}'::text[]), COALESCE($16, '{}'::text[]),
                             $17, CASE WHEN $17 THEN NOW() END, CASE WHEN $17 THEN $13::char(26) END, COALESCE($18, true))
                     RETURNING ${PROFILE_COLS}`,
                    [generateUlid(), serverId, b.name, b.botId, b.hostId, b.adapter, b.model ?? null, b.effort ?? null,
                     b.workdirAlias, b.wakeBudget ?? null, b.tokenBudget ?? null, b.runTimeoutSec ?? null, request.userId, b.workspaceId ?? null,
                     b.toolPresets ?? null, b.allowedTools ?? null, b.hostModeAck === true, b.showLiveOutput ?? null]
                );
                return { status: 201, body: profileJson(row.rows[0]) };
            });
            return reply.status(result.status).send(result.body);
        } catch (err: any) {
            if (err.code === '23505') return reply.status(409).send({ error: 'A profile with this name exists' });
            throw err;
        }
    });

    // GET /servers/:serverId/agent-profiles → 200 [profile] (any member)
    app.get('/servers/:serverId/agent-profiles', async (request, reply) => {
        const { serverId } = request.params as any;
        const db = request.dbClient!;
        const member = await db.query('SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2', [serverId, request.userId]);
        if (member.rows.length === 0) return reply.status(403).send({ error: 'forbidden' });
        // As the table owner: `boxed` reads agent_hosts, which members can't
        const rows = await asService(db, () => db.query(`SELECT ${PROFILE_COLS} FROM agent_profiles WHERE server_id = $1 ORDER BY name`, [serverId]));
        return reply.send(rows.rows.map(profileJson));
    });

    // PATCH /servers/:serverId/agent-profiles/:profileId → 200 profile
    // Changing adapter, host or workdir bumps the generation and clears its sessions'
    // native IDs in the same transaction, so they rehydrate instead of resuming.
    app.patch('/servers/:serverId/agent-profiles/:profileId', {
        schema: {
            body: {
                type: 'object',
                additionalProperties: false,
                minProperties: 1,
                properties: profileFields,
            },
        },
    }, async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const { profileId } = request.params as any;
        const b = request.body as any;
        const db = request.dbClient!;
        if (b.hostModeAck === false) return reply.status(400).send({ error: HOST_MODE_ACK_REQUIRED });
        let result: { status: number; body: any };
        try { result = await asService(db, async () => {
            const cur = await db.query(
                `SELECT * FROM agent_profiles WHERE id = $1 AND server_id = $2 FOR UPDATE`, [profileId, serverId]
            );
            const p = cur.rows[0];
            if (!p) return { status: 404, body: { error: 'Profile not found' } };
            // A box's profile is the box's (its settings); only the session limits are set here
            if (await isBoxProfile(db, profileId) && Object.keys(b).some(k => !BOX_PROFILE_FIELDS.has(k))) return { status: 409, body: { error: BOX_PROFILE } };
            if (b.workspaceId !== undefined && b.workspaceId !== p.workspace_id) {
                const used = await db.query(`SELECT 1 FROM agent_sessions WHERE profile_id = $1 AND state <> 'ended' LIMIT 1`, [profileId]);
                if (used.rows.length) return { status: 409, body: { error: 'End this profile\'s sessions before changing its workspace' } };
            }
            if (b.sessionMode !== undefined && b.sessionMode !== (p.session_mode ?? 'runs')) {
                // Live terminals: a boxed agent whose harness has a live mode (boxes/adapters.ts `live`), and not while a
                // session is live (it would change under the CLI)
                if (b.sessionMode === 'live') {
                    const box = await db.query(`SELECT 1 FROM agent_boxes WHERE profile_id = $1 AND deleted_at IS NULL`, [profileId]);
                    const adapter = b.adapter ?? p.adapter;
                    if (!box.rows.length || !boxLive(adapter)) return { status: 409, body: liveNotSupported(adapter, box.rows.length > 0) };
                    // The box's use is booked to its owner (lib/person-budget.ts). A person with a budget: only modes that count
                    // tokens, and this harness's live mode reports none.
                    if (!boxLive(adapter)!.tokens) {
                        const who = (await db.query(
                            `SELECT btrim(o.id) AS id, o.username FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id JOIN servers srv ON srv.id = b.server_id
                             JOIN users o ON o.id = ${BOX_APPROVER_SQL} WHERE b.profile_id = $1 AND b.deleted_at IS NULL`, [profileId])).rows[0];
                        if (who && await budgetOf(db, serverId, who.id)) return { status: 409, body: { error: 'budget_needs_token_counts',
                            message: `${p.name} cannot switch to live terminal mode: its use is booked to ${who.username}, who has a budget on this server, and this agent's live terminal mode does not count tokens, so its use could not be counted against the budget. Keep it on per-wake runs, or remove ${who.username}'s budget first.` } };
                    }
                }
                const used = await db.query(
                    `SELECT btrim(s.channel_id) AS channel_id, c.name AS channel_name FROM agent_sessions s JOIN channels c ON c.id = s.channel_id
                     WHERE s.profile_id = $1 AND s.state = 'live' AND s.kind = 'hosted' ORDER BY c.name LIMIT 20`, [profileId]);
                if (used.rows.length) {
                    // Name the channels so the settings page can say where to /end it
                    const channels = used.rows.map((r: any) => ({ id: r.channel_id, name: r.channel_name }));
                    return { status: 409, body: { error: 'end_sessions_before_changing_mode', profile: p.name, channels,
                        message: `End its session in ${channels.map((c: any) => `#${c.name}`).join(', ')} first: /end ${p.name}` } };
                }
            }
            const bad = await checkRefs(db, serverId, b.botId, b.hostId);
            if (bad) return { status: 400, body: { error: bad } };
            if (missingModel(b.adapter ?? p.adapter, 'model' in b ? b.model : p.model)) return { status: 400, body: { error: OPENCODE_MODEL_REQUIRED } };
            // Moving to another host (checkRefs: a machine one) runs it unboxed there: the owner acknowledges that
            const moved = b.hostId !== undefined && b.hostId !== p.host_id.trim();
            if (moved && b.hostModeAck !== true) return { status: 400, body: { error: HOST_MODE_ACK_REQUIRED } };

            const incompatible = (b.adapter !== undefined && b.adapter !== p.adapter)
                || (b.hostId !== undefined && b.hostId !== p.host_id.trim())
                || (b.workdirAlias !== undefined && b.workdirAlias !== p.workdir_alias)
                || (b.botId !== undefined && b.botId !== p.bot_id.trim());
            if (b.botId !== undefined && b.botId !== p.bot_id.trim()) {
                const used = await db.query(`SELECT 1 FROM agent_sessions WHERE profile_id = $1 AND state <> 'ended' LIMIT 1`, [profileId]);
                if (used.rows.length > 0) return { status: 409, body: { error: 'End this profile\'s sessions before changing its bot' } };
            }
            {
                const row = await db.query(
                    `UPDATE agent_profiles SET
                        name = COALESCE($3, name), bot_id = COALESCE($4, bot_id), host_id = COALESCE($5, host_id),
                        adapter = COALESCE($6, adapter),
                        model = CASE WHEN $7::boolean THEN $8 ELSE model END,
                        effort = CASE WHEN $9::boolean THEN $10 ELSE effort END,
                        workdir_alias = COALESCE($11, workdir_alias),
                        workspace_id = COALESCE($16, workspace_id),
                        wake_budget = CASE WHEN $22::boolean THEN $12 ELSE wake_budget END,
                        token_budget = CASE WHEN $23::boolean THEN $13 ELSE token_budget END,
                        run_timeout_sec = CASE WHEN $24::boolean THEN $14 ELSE run_timeout_sec END,
                        show_live_output = COALESCE($25, show_live_output),
                        session_mode = COALESCE($26, session_mode),
                        generation = generation + CASE WHEN $15::boolean THEN 1 ELSE 0 END,
                        tool_presets = COALESCE($17, tool_presets), allowed_tools = COALESCE($18, allowed_tools),
                        host_mode = host_mode OR $19::boolean,
                        host_mode_ack_at = CASE WHEN $19::boolean AND (NOT host_mode OR $21::boolean OR host_mode_ack_at IS NULL) THEN NOW() ELSE host_mode_ack_at END,
                        host_mode_ack_by = CASE WHEN $19::boolean AND (NOT host_mode OR $21::boolean OR host_mode_ack_at IS NULL) THEN $20 ELSE host_mode_ack_by END,
                        updated_at = NOW()
                     WHERE id = $1 AND server_id = $2 RETURNING ${PROFILE_COLS}`,
                    [profileId, serverId, b.name ?? null, b.botId ?? null, b.hostId ?? null, b.adapter ?? null,
                     'model' in b, b.model ?? null, 'effort' in b, b.effort ?? null, b.workdirAlias ?? null,
                     b.wakeBudget ?? null, b.tokenBudget ?? null, b.runTimeoutSec ?? null, incompatible, b.workspaceId ?? null,
                     b.toolPresets ?? null, b.allowedTools ?? null, b.hostModeAck === true, request.userId, moved,
                     'wakeBudget' in b, 'tokenBudget' in b, 'runTimeoutSec' in b, b.showLiveOutput ?? null, b.sessionMode ?? null]
                );
                // A profile's limits reach its sessions: the wake and run time limits are read from the
                // profile at every wake. A session's own token limit (set on its card, or given to a
                // subtask) gives way when the profile's is now looser, so removing or raising the limit
                // here lifts it everywhere; a higher limit set on one session survives a lower profile one.
                if ('tokenBudget' in b) {
                    await db.query(
                        `UPDATE agent_sessions SET token_budget = NULL
                         WHERE profile_id = $1 AND state <> 'ended' AND token_budget IS NOT NULL AND ($2::bigint IS NULL OR token_budget <= $2)`,
                        [profileId, b.tokenBudget]
                    );
                }
                // A shelved session picks up the new mode when it is resumed
                if (b.sessionMode !== undefined && b.sessionMode !== (p.session_mode ?? 'runs')) {
                    // What was already pushed to a live session is finished with: a per-wake claim must never take a pushed message again
                    await db.query(
                        `UPDATE agent_inbox SET acked_at = NOW() WHERE acked_at IS NULL AND batch_id IS NULL AND live_sent_at IS NOT NULL
                         AND session_id IN (SELECT id FROM agent_sessions WHERE profile_id = $1)`, [profileId]);
                }
                if (b.sessionMode !== undefined) {
                    await db.query(`UPDATE agent_sessions SET live_mode = $2 WHERE profile_id = $1 AND state <> 'ended' AND kind = 'hosted' AND thread_id IS NULL`, [profileId, b.sessionMode === 'live']);
                }
                if (incompatible) {
                    await db.query(`UPDATE agent_sessions SET native_session_id = NULL WHERE profile_id = $1`, [profileId]);
                }
                if (b.adapter !== undefined && b.adapter !== p.adapter) {
                    // The owner moved this bot to another CLI: its tokens bind to the new client on next use (#39)
                    const cleared = await db.query(
                        `UPDATE bot_tokens SET bound_client = NULL, bound_at = NULL WHERE bot_id = $1 AND bound_client IS NOT NULL RETURNING id`,
                        [row.rows[0].bot_id]
                    );
                    for (const t of cleared.rows) {
                        await db.query(
                            `INSERT INTO audit_log (id, server_id, actor_id, action, target_type, target_id, changes)
                             VALUES ($1, $2, $3, 'bot_token_binding_clear', 'bot', $4, $5)`,
                            [generateUlid(), serverId, request.userId, row.rows[0].bot_id.trim(),
                             JSON.stringify({ tokenId: t.id.trim(), via: 'profile adapter change', profileId, adapter: b.adapter })]
                        );
                    }
                }
                return { status: 200, body: profileJson(row.rows[0]) };
            }
        }); } catch (err: any) {
            if (err.code === '23505') return reply.status(409).send({ error: 'A profile with this name exists' });
            throw err;
        }
        return reply.status(result.status).send(result.body);
    });

    // DELETE /servers/:serverId/agent-profiles/:profileId → 204 (only without open sessions)
    app.delete('/servers/:serverId/agent-profiles/:profileId', async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const { profileId } = request.params as any;
        const db = request.dbClient!;
        const result = await asService(db, async () => {
            // Deleting a box's profile would delete the box with it: that is DELETE /boxes/:boxId
            if (await isBoxProfile(db, profileId)) return 'box';
            const open = await db.query(`SELECT 1 FROM agent_sessions WHERE profile_id = $1 AND state <> 'ended' LIMIT 1`, [profileId]);
            if (open.rows.length > 0) return 409;
            const del = await db.query(`DELETE FROM agent_profiles WHERE id = $1 AND server_id = $2 RETURNING id`, [profileId, serverId]);
            return del.rows.length > 0 ? 204 : 404;
        });
        if (result === 'box') return reply.status(409).send({ error: BOX_PROFILE });
        if (result === 409) return reply.status(409).send({ error: 'End this profile\'s sessions first' });
        if (result === 404) return reply.status(404).send({ error: 'Profile not found' });
        return reply.status(204).send();
    });

    // ─── Create an agent in one step (owner): bot + token + channel access + profile ───

    // POST /servers/:serverId/agents → 201 { bot, token, profile } (the token is shown once;
    // it goes into the host's config, never into a channel)
    app.post('/servers/:serverId/agents', {
        schema: {
            body: {
                type: 'object',
                required: ['name', 'adapter', 'hostId', 'workdirAlias'],
                additionalProperties: false,
                properties: {
                    name: profileFields.name,
                    adapter: profileFields.adapter,
                    hostId: profileFields.hostId,
                    workdirAlias: profileFields.workdirAlias,
                    workspaceId: profileFields.workspaceId,
                    model: profileFields.model,
                    effort: profileFields.effort,
                    channelId: LENGTH_ID_SCHEMA,
                    hostModeAck,
                },
            },
        },
    }, async (request, reply) => {
        const serverId = await requireOwner(request, reply);
        if (!serverId) return reply;
        const b = request.body as any;
        const db = request.dbClient!;
        if (missingModel(b.adapter, b.model)) return reply.status(400).send({ error: OPENCODE_MODEL_REQUIRED });
        // checkRefs only accepts machine hosts, so every profile made here runs unboxed
        if (b.hostModeAck !== true) return reply.status(400).send({ error: HOST_MODE_ACK_REQUIRED });
        const { tokenId, secretHash, raw } = await generateBotToken();
        try {
            const result = await asService(db, async () => {
                const bad = await checkRefs(db, serverId, undefined, b.hostId);
                if (bad) return { status: 400, body: { error: bad } };
                if (b.channelId) {
                    const ch = await db.query(`SELECT 1 FROM channels WHERE id = $1 AND server_id = $2`, [b.channelId, serverId]);
                    if (ch.rows.length === 0) return { status: 400, body: { error: 'Unknown channel' } };
                }
                const botId = generateUlid();
                await db.query(
                    `INSERT INTO users (id, username, bot, bot_owner_id, server_id) VALUES ($1, $2, true, $3, $4)`,
                    [botId, b.name, request.userId, serverId]
                );
                await db.query(
                    `INSERT INTO bot_tokens (id, bot_id, secret_hash, name, created_by, purpose) VALUES ($1, $2, $3, $4, $5, 'host')`,
                    [tokenId, botId, secretHash, 'agent host', request.userId]
                );
                if (b.channelId) {
                    await db.query(
                        `INSERT INTO bot_channel_access (bot_id, channel_id, granted_by) VALUES ($1, $2, $3)`,
                        [botId, b.channelId, request.userId]
                    );
                }
                const profile = await db.query(
                    `INSERT INTO agent_profiles (id, server_id, name, bot_id, host_id, adapter, model, effort, workdir_alias, created_by, workspace_id,
                                                 host_mode, host_mode_ack_at, host_mode_ack_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, COALESCE($11, 'primary'), $12, CASE WHEN $12 THEN NOW() END, CASE WHEN $12 THEN $10::char(26) END)
                     RETURNING ${PROFILE_COLS}`,
                    [generateUlid(), serverId, b.name, botId, b.hostId, b.adapter, b.model ?? null, b.effort ?? null, b.workdirAlias, request.userId, b.workspaceId ?? null,
                     b.hostModeAck === true]
                );
                return {
                    status: 201,
                    body: { bot: { id: botId, username: b.name }, token: raw, profile: profileJson(profile.rows[0]) },
                };
            });
            return reply.status(result.status).send(result.body);
        } catch (err: any) {
            if (err.code === '23505') return reply.status(409).send({ error: 'That name is taken by a user, bot or profile' });
            throw err;
        }
    });

    await agentHostApiRoutes(app);
}
