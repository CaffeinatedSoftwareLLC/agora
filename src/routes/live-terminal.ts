import { FastifyInstance } from 'fastify';
import { asService } from '../lib/agent-sessions';
import { boxLive } from '../lib/boxes/adapters';
import { LIVE_SESSION_FROM_SQL, LIVE_SESSION_IS_LIVE_SQL, LIVE_SESSION_OWNER_SQL, liveHub, viewerRole } from '../lib/boxes/live-hub';
import { LENGTH_ID_SCHEMA } from './shared';

/**
 * The page behind "Open terminal" on a live-terminal agent (docs/planning/live-terminals.md). This route
 * only says who the caller is for this session and what state it is in; the screen itself comes over the
 * live hub's socket (src/lib/boxes/live-hub.ts), which checks everything again. "No such session" and
 * "not yours to watch" answer the same, so the route is not a way to find sessions.
 */


export async function liveTerminalRoutes(app: FastifyInstance) {
    // GET /live-terminals → { terminals: [...] }: the caller's OWN live terminals, in every server they are in.
    // A row is here exactly when viewerRole would answer 'owner' for it (the same SQL: LIVE_SESSION_OWNER_SQL),
    // so a box that has no owner, or still owes its wipe after a change of owner, is in nobody's list, and a
    // terminal a person may only watch is not in theirs. Read as the table owner, scoped by the caller's own id.
    app.get('/live-terminals', {
        config: { rateLimit: { max: 60, timeWindow: '1 minute' } },
    }, async (request, reply) => {
        if (!request.userId || request.isBot) return reply.status(403).send({ error: 'forbidden' });
        const userId = request.userId.trim();
        const rows = (await app.db.query(
            `SELECT s.id, s.server_id, srv.name AS server_name, s.channel_id, c.name AS channel_name, s.live_state, s.live_note, s.wakes_used, s.tokens_used,
                    p.name AS profile, p.adapter, b.id AS box_id, h.live_protocol
             FROM ${LIVE_SESSION_FROM_SQL} JOIN channels c ON c.id = s.channel_id JOIN users u ON u.id = $1
             LEFT JOIN agent_hosts h ON h.id = b.host_id
             WHERE ${LIVE_SESSION_IS_LIVE_SQL} AND ${LIVE_SESSION_OWNER_SQL} = $1 AND NOT u.bot AND u.account_status = 'active'
             ORDER BY srv.name, c.name, p.name, s.id
             LIMIT 200`, [userId])).rows;
        const hub = liveHub();
        return reply.send({ terminals: rows.map((row: any) => {
            const sessionId = row.id.trim();
            const live = hub?.stateOf(sessionId) ?? null;
            const boxId = row.box_id?.trim() ?? null;
            const live_ = boxLive(row.adapter);
            return {
                sessionId, serverId: row.server_id.trim(), serverName: row.server_name,
                channelId: row.channel_id.trim(), channelName: row.channel_name,
                // A box is named after its agent
                profile: row.profile, harness: row.adapter, boxId, boxName: boxId ? row.profile : null,
                state: live?.state ?? row.live_state ?? 'stopped', note: live?.note ?? row.live_note ?? null,
                hostConnected: !!boxId && !!hub?.hostConnected(boxId), needsUpdate: !!boxId && !(Number(row.live_protocol) >= 1),
                controlsBy: live?.controlsBy ?? null, held: live?.held ?? false,
                wakesUsed: Number(row.wakes_used),
                // How a chat message reaches this harness's CLI, and whether its token use is measured in live mode (the registry says)
                delivery: live_?.delivery ?? null, tokensMeasured: live_?.tokens ?? false, tokensUsed: Number(row.tokens_used),
            };
        }) });
    });

    // GET /servers/:serverId/live-terminals/:sessionId → { role, profile, channel, state, ... }
    app.get('/servers/:serverId/live-terminals/:sessionId', {
        config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
        schema: { params: { type: 'object', properties: { serverId: LENGTH_ID_SCHEMA, sessionId: LENGTH_ID_SCHEMA } } },
    }, async (request, reply) => {
        if (!request.userId || request.isBot) return reply.status(403).send({ error: 'forbidden' });
        const { serverId, sessionId } = request.params as { serverId: string; sessionId: string };
        const db = request.dbClient!;
        const out = await asService(db, async () => {
            const role = await viewerRole(app.db, sessionId, request.userId!.trim());
            const row = role ? (await db.query(
                `SELECT s.id, s.server_id, s.channel_id, s.live_state, s.live_note, s.wakes_used, s.tokens_used, c.name AS channel_name, p.name AS profile, p.adapter, p.wake_budget,
                        b.id AS box_id, h.live_protocol
                 FROM agent_sessions s JOIN agent_profiles p ON p.id = s.profile_id JOIN channels c ON c.id = s.channel_id
                 LEFT JOIN agent_boxes b ON b.profile_id = p.id AND b.deleted_at IS NULL LEFT JOIN agent_hosts h ON h.id = b.host_id
                 WHERE s.id = $1 AND s.server_id = $2`, [sessionId, serverId])).rows[0] : null;
            if (!role || !row) return { status: 404, body: { error: 'not_found' } };
            const hub = liveHub()?.stateOf(sessionId) ?? null;
            const hostConnected = !!row.box_id && !!liveHub()?.hostConnected(row.box_id.trim());
            return { status: 200, body: {
                sessionId, profile: row.profile, channelId: row.channel_id.trim(), channelName: row.channel_name,
                role, canType: role === 'owner',
                state: hub?.state ?? row.live_state ?? 'stopped', note: hub?.note ?? row.live_note ?? null,
                controlsBy: hub?.controlsBy ?? null, held: hub?.held ?? false,
                hostConnected, needsUpdate: !!row.box_id && !(Number(row.live_protocol) >= 1),
                // Token use is measured only for a harness whose CLI reports it (boxes/adapters.ts `live.tokens`)
                tokensMeasured: !!boxLive(row.adapter)?.tokens, tokensUsed: Number(row.tokens_used), wakesUsed: Number(row.wakes_used),
                adapter: row.adapter, delivery: boxLive(row.adapter)?.delivery ?? 'mcp',
            } };
        });
        return reply.status(out.status).send(out.body);
    });
}
