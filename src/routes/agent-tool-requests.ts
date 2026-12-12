import { FastifyInstance } from 'fastify';
import { generateUlid } from '../utils/ulid';
import { canViewChannel } from '../lib/channel-access';
import { cannotDirect, isServerOwner, stampAuthority } from '../lib/direct-agents';
import { asService } from '../lib/agent-sessions';
import { cancelReason, postNotice, sessionUpdate, type Notice } from '../lib/agent-runs';
import { cardText, liveCardText, REQUEST_TTL_HOURS } from '../lib/agent-permissions';
import { runCardText, RUN_APPROVAL_TTL_HOURS, wakeAuthMode } from '../lib/provider-terms';
import { LENGTH_ID_SCHEMA } from './shared';

/**
 * Approve or deny a tool a hosted agent was denied (#73), from the card in the channel.
 *
 * - once: the owner or a director (people only, not bots); the rule is granted to the
 *   session's next run, and the agent is woken to retry.
 * - always: the server owner only; the rule is added to the agent's profile.
 * - deny: the owner or a director.
 *
 * On a 'subscription' profile (src/lib/provider-terms.ts) only the owner's approval wakes
 * the agent; a director's "once" is kept for the next run the owner triggers.
 *
 * Live requests (#93): a running Codex turn waits on this card for one request. Approving it
 * lets that one step run; nothing is granted to a later run. It can be approved only while the
 * host still waits and the run is still going; otherwise it is expired (410). On a
 * subscription or siwc profile only the person whose approval may wake the agent approves it.
 *
 * Run approvals (agent-run-approvals): a profile with run approval posts a card before each
 * wake; only the server owner approves or denies it.
 */


class Refusal extends Error {
    constructor(public status: number, public body: any) { super(body?.error ?? 'error'); }
}

export async function agentToolRequestRoutes(app: FastifyInstance) {
    // POST /channels/:id/agent-tool-requests/:requestId → 200 { id, status }
    app.post('/channels/:id/agent-tool-requests/:requestId', {
        schema: {
            params: { type: 'object', properties: { id: LENGTH_ID_SCHEMA, requestId: LENGTH_ID_SCHEMA } },
            body: {
                type: 'object', required: ['decision'], additionalProperties: false,
                properties: { decision: { type: 'string', enum: ['once', 'always', 'deny'] } },
            },
        },
    }, async (request, reply) => {
        const { id: channelId, requestId } = request.params as { id: string; requestId: string };
        const { decision } = request.body as { decision: 'once' | 'always' | 'deny' };
        const db = request.dbClient!;
        const userId = request.userId!;
        if (request.isBot) return reply.status(403).send({ error: 'Only people can approve agent tools' });

        const access = await canViewChannel(db, channelId, userId, false);
        if (!access.allowed) return reply.status(403).send({ error: 'Channel access denied' });
        if (!await stampAuthority(db, channelId, userId, false)) return reply.status(403).send(await cannotDirect(db, channelId, userId));

        const notices: Notice[] = [];
        try {
            const result = await asService(db, async () => {
                const found = await db.query(
                    `SELECT r.session_id, r.profile_id, r.server_id FROM agent_tool_requests r
                     JOIN agent_sessions s ON s.id = r.session_id
                     WHERE r.id = $1 AND s.channel_id = $2`,
                    [requestId, channelId]
                );
                const ref = found.rows[0];
                if (!ref) throw new Refusal(404, { error: 'Request not found' });
                if (decision === 'always' && !await isServerOwner(db, ref.server_id.trim(), userId)) {
                    throw new Refusal(403, { error: 'Only the server owner can always allow a tool' });
                }
                // Lock order, as everywhere: profile → session → request
                await db.query(`SELECT 1 FROM agent_profiles WHERE id = $1 ${decision === 'always' ? 'FOR UPDATE' : 'FOR SHARE'}`, [ref.profile_id]);
                const s = await db.query(
                    `SELECT s.state, p.name, p.auth_mode, p.host_mode, p.plan_owner_id FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1 FOR UPDATE OF s`,
                    [ref.session_id]
                );
                const r = await db.query(
                    `SELECT t.*, t.created_at < NOW() - make_interval(hours => $2) AS expired,
                            (t.request_key IS NOT NULL) AS live,
                            (t.request_key IS NOT NULL AND (t.waiting_until IS NULL OR t.waiting_until <= NOW() OR ar.status IS DISTINCT FROM 'claimed')) AS live_over
                     FROM agent_tool_requests t LEFT JOIN agent_runs ar ON ar.id = t.run_id WHERE t.id = $1 FOR UPDATE OF t`,
                    [requestId, REQUEST_TTL_HOURS]
                );
                const req = r.rows[0];
                if (req.status !== 'pending' && req.status !== 'waiting') throw new Refusal(409, { error: 'already_decided', status: req.status });
                if ((req.expired || req.live_over) && decision !== 'deny') throw new Refusal(410, { error: 'expired' });
                // A waiting step is released only while its run may go on: not after /stop, /end,
                // a shelve, a paused bot or lost channel access (the run is still claimed until
                // the host notices; the host's poll applies the same check)
                if (req.live && decision !== 'deny') {
                    const run = (await db.query('SELECT * FROM agent_runs WHERE id = $1', [req.run_id])).rows[0];
                    if (s.rows[0].state !== 'live' || !run || await cancelReason(db, run)) throw new Refusal(410, { error: 'expired' });
                }

                // An approval wakes a live agent to retry, or lets a waiting step run. A subscription
                // agent runs only when the owner triggers it (a siwc agent: its plan owner), so
                // anyone else's approval waits, and can't release a step held on the plan.
                const mode = wakeAuthMode(s.rows[0]);
                const mayWake = mode === 'api_key'
                    || (mode === 'siwc' ? s.rows[0].plan_owner_id?.trim() === userId : await isServerOwner(db, ref.server_id.trim(), userId));
                if (req.live && decision !== 'deny' && !mayWake) {
                    throw new Refusal(403, { error: mode === 'siwc' ? 'Only the plan owner can approve a waiting step' : 'Only the server owner can approve a waiting step' });
                }

                const status = decision === 'deny' ? 'denied' : decision;
                await db.query(
                    // A live "once" is used up by the step that waits for it: never granted to a later run
                    `UPDATE agent_tool_requests SET status = $2::text, decided_by = $3, decided_at = NOW(),
                            consumed_by_run = CASE WHEN request_key IS NOT NULL AND $2::text = 'once' THEN run_id ELSE consumed_by_run END
                     WHERE id = $1`,
                    [requestId, status, userId]
                );
                if (decision === 'always') {
                    await db.query(
                        `UPDATE agent_profiles SET allowed_tools = array_append(allowed_tools, $2::text), updated_at = NOW()
                         WHERE id = $1 AND NOT ($2::text = ANY(allowed_tools)) AND cardinality(allowed_tools) < 100`,
                        [ref.profile_id, req.tool]
                    );
                }

                const who = (await db.query('SELECT username FROM users WHERE id = $1', [userId])).rows[0]?.username ?? 'someone';
                const profile = s.rows[0].name;
                if (req.message_id) {
                    const content = req.live
                        ? liveCardText(profile, req.tool, status, (await db.query('SELECT system_data FROM messages WHERE id = $1', [req.message_id])).rows[0]?.system_data?.detail ?? null, { who })
                        : cardText(profile, req.tool, status, who);
                    const updated = await db.query(
                        `UPDATE messages SET content = $2, system_data = system_data || $3::jsonb, edited_at = NOW()
                         WHERE id = $1 RETURNING system_data, edited_at`,
                        [req.message_id, content, JSON.stringify({ status, decidedBy: userId })]
                    );
                    if (updated.rows[0]) {
                        notices.push({
                            channelId: channelId.trim(), eventName: 'MessageUpdate',
                            event: { id: req.message_id.trim(), channelId: channelId.trim(), content, editedAt: updated.rows[0].edited_at, systemData: updated.rows[0].system_data },
                        });
                    }
                }
                // The notice is the woken agent's batch; a live request's run is still going instead
                if (!req.live && decision !== 'deny' && s.rows[0].state === 'live' && mayWake) {
                    const notice = await postNotice(db, channelId,
                        `${who} ${decision === 'always' ? 'always allowed' : 'approved once'} \`${req.tool}\` for ${profile}. Retry the step that needed it.`);
                    notices.push(notice);
                    await db.query(
                        `INSERT INTO agent_inbox (id, session_id, message_id, reason) VALUES ($1, $2, $3, 'command')`,
                        [generateUlid(), ref.session_id, notice.event.id]
                    );
                    notices.push(await sessionUpdate(db, ref.session_id, false));
                }
                return { id: requestId, status };
            });
            request.pendingEvents ??= [];
            for (const n of notices) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
            return reply.send(result);
        } catch (err) {
            if (err instanceof Refusal) return reply.status(err.status).send(err.body);
            throw err;
        }
    });

    // POST /channels/:id/agent-run-approvals/:approvalId → 200 { id, status }
    // Owner only: the card stands for one wake of an agent the owner approves run by run.
    app.post('/channels/:id/agent-run-approvals/:approvalId', {
        schema: {
            params: { type: 'object', properties: { id: LENGTH_ID_SCHEMA, approvalId: LENGTH_ID_SCHEMA } },
            body: {
                type: 'object', required: ['decision'], additionalProperties: false,
                properties: { decision: { type: 'string', enum: ['approve', 'deny'] } },
            },
        },
    }, async (request, reply) => {
        const { id: channelId, approvalId } = request.params as { id: string; approvalId: string };
        const { decision } = request.body as { decision: 'approve' | 'deny' };
        const db = request.dbClient!;
        const userId = request.userId!;
        if (request.isBot) return reply.status(403).send({ error: 'Only the server owner can approve agent runs' });
        const access = await canViewChannel(db, channelId, userId, false);
        if (!access.allowed) return reply.status(403).send({ error: 'Channel access denied' });

        const notices: Notice[] = [];
        try {
            const result = await asService(db, async () => {
                const found = await db.query(
                    `SELECT a.session_id, a.server_id, s.profile_id FROM agent_run_approvals a
                     JOIN agent_sessions s ON s.id = a.session_id
                     WHERE a.id = $1 AND s.channel_id = $2`,
                    [approvalId, channelId]
                );
                const ref = found.rows[0];
                if (!ref) throw new Refusal(404, { error: 'Request not found' });
                if (!await isServerOwner(db, ref.server_id.trim(), userId)) {
                    throw new Refusal(403, { error: 'Only the server owner can approve agent runs' });
                }
                // Lock order, as everywhere: profile → session → approval
                await db.query(`SELECT 1 FROM agent_profiles WHERE id = $1 FOR SHARE`, [ref.profile_id]);
                const s = await db.query(
                    `SELECT s.state, p.name FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id WHERE s.id = $1 FOR UPDATE OF s`,
                    [ref.session_id]
                );
                const r = await db.query(
                    `SELECT *, created_at < NOW() - make_interval(hours => $2) AS expired FROM agent_run_approvals WHERE id = $1 FOR UPDATE`,
                    [approvalId, RUN_APPROVAL_TTL_HOURS]
                );
                const row = r.rows[0];
                if (row.status !== 'pending') throw new Refusal(409, { error: 'already_decided', status: row.status });
                if (row.expired && decision === 'approve') throw new Refusal(410, { error: 'expired' });

                const status = decision === 'approve' ? 'approved' : 'denied';
                await db.query(
                    `UPDATE agent_run_approvals SET status = $2, decided_by = $3, decided_at = NOW() WHERE id = $1`,
                    [approvalId, status, userId]
                );
                // A denial drops the waiting work; the next message addressed to the agent asks again
                if (status === 'denied') {
                    await db.query(
                        `UPDATE agent_inbox SET acked_at = NOW() WHERE session_id = $1 AND acked_at IS NULL
                           AND (batch_id IS NULL OR batch_id IN (SELECT id FROM agent_batches WHERE session_id = $1 AND status = 'retry'))`,
                        [ref.session_id]
                    );
                    await db.query(`UPDATE agent_batches SET status = 'dropped', finished_at = NOW() WHERE session_id = $1 AND status = 'retry'`, [ref.session_id]);
                }
                const who = (await db.query('SELECT username FROM users WHERE id = $1', [userId])).rows[0]?.username ?? 'the owner';
                if (row.message_id) {
                    const content = runCardText(s.rows[0].name, status, who);
                    const updated = await db.query(
                        `UPDATE messages SET content = $2, system_data = system_data || $3::jsonb, edited_at = NOW()
                         WHERE id = $1 RETURNING system_data, edited_at`,
                        [row.message_id, content, JSON.stringify({ status, decidedBy: userId })]
                    );
                    if (updated.rows[0]) {
                        notices.push({
                            channelId: channelId.trim(), eventName: 'MessageUpdate',
                            event: { id: row.message_id.trim(), channelId: channelId.trim(), content, editedAt: updated.rows[0].edited_at, systemData: updated.rows[0].system_data },
                        });
                    }
                }
                if (s.rows[0].state === 'live') notices.push(await sessionUpdate(db, ref.session_id, false));
                return { id: approvalId, status };
            });
            request.pendingEvents ??= [];
            for (const n of notices) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
            return reply.send(result);
        } catch (err) {
            if (err instanceof Refusal) return reply.status(err.status).send(err.body);
            throw err;
        }
    });
}
