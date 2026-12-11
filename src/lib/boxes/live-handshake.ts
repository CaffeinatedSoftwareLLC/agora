import type { Pool } from 'pg';
import type { Socket } from 'socket.io';
import { verifyToken, sessionEndsAt, sessionLimitError } from '../../auth/tokens';
import { isTokenBlacklisted } from '../../auth/token-blacklist';
import { verifyBotSecret } from '../../auth/bot-tokens';
import { originAllowed, originSchemeMatches, sessionTokenFromHeaders } from '../../auth/session-cookie';
import type { ProvenanceCredential } from './provenance';
import type { LiveHub } from './live-hub';
import { viewerRole } from './live-access';
import {
    LIVE_PROTOCOL, MAX_VIEWERS_PER_USER, MAX_VIEWERS_PER_SESSION, MAX_PREVIEW_SOCKETS_PER_USER, SESSION_ID,
    type LiveHostInfo, type LiveViewerInfo, type LivePreviewInfo,
} from './live-types';

// ─── The handshake (called from src/gateway.ts) ───

export interface LiveAuthDeps {
    db: Pool;
    jwtSecret: string;
    hub: LiveHub;
    provenanceRefused(headers: Record<string, string | string[] | undefined>, cred: ProvenanceCredential): Promise<string | null>;
}

export const isLiveHandshake = (auth: unknown) => {
    const t = (auth as { type?: unknown } | undefined)?.type;
    return t === 'live' || t === 'live-view' || t === 'live-view-many';
};

const HOST_TOKEN = /^ah_([0-9A-HJKMNP-TV-Z]{26})\.(.+)$/;
const intOrNull = (v: unknown) => v === null || v === undefined ? null : Number(v);

export async function liveHandshake(d: LiveAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const type = (socket.handshake.auth as { type?: string })?.type;
    try {
        if (type === 'live') return await hostHandshake(d, socket, next);
        return type === 'live-view-many' ? await previewHandshake(d, socket, next) : await viewerHandshake(d, socket, next);
    } catch {
        return next(new Error('Invalid token'));
    }
}

async function hostHandshake(d: LiveAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const auth = socket.handshake.auth as { token?: unknown; liveProtocol?: unknown };
    const m = typeof auth.token === 'string' ? HOST_TOKEN.exec(auth.token) : null;
    if (!m) return next(new Error('Malformed host token'));
    const row = (await d.db.query(
        `SELECT h.id, h.server_id, h.secret_hash, h.kind, h.box_id, h.box_generation, b.generation AS box_current_generation, b.desired_state, b.owner_wipe_owed_at
         FROM agent_hosts h LEFT JOIN agent_boxes b ON b.id = h.box_id WHERE h.id = $1 AND h.revoked_at IS NULL`, [m[1]])).rows[0];
    if (!row) return next(new Error('Invalid host token'));
    // (the box signature rule first, from the row alone: it needs no secret)
    const refused = await d.provenanceRefused(socket.handshake.headers, {
        kind: 'host', id: row.id.trim(), serverId: row.server_id.trim(), boxId: row.box_id?.trim() || null,
        generation: intOrNull(row.box_generation), currentGeneration: intOrNull(row.box_current_generation),
    });
    if (refused) return next(new Error(refused));
    // Live terminals are for boxes: on a machine this would be a pty on the owner's own computer
    if (row.kind !== 'box' || !row.box_id || row.desired_state === 'deleted') return next(new Error('box_hosts_only'));
    // A host socket of a generation the box has left is refused (an old container still running)
    if (Number(row.box_generation) !== Number(row.box_current_generation)) return next(new Error('box_changed'));
    // A box that changed hands is wiped before anything of it is shown again: its old container stays off the hub
    if (row.owner_wipe_owed_at) return next(new Error('box_changed'));
    const protocol = Number.isInteger(auth.liveProtocol) ? Math.min(auth.liveProtocol as number, LIVE_PROTOCOL) : 0;
    if (protocol < LIVE_PROTOCOL) return next(new Error('unsupported_protocol'));
    // A box that already has its host is answered before the (slow) secret check: a second socket costs nothing
    if (d.hub.hostConnected(row.box_id.trim(), Number(row.box_generation))) return next(new Error('host_already_connected'));
    if (!await verifyBotSecret(m[2], row.secret_hash)) return next(new Error('Invalid host token'));
    await d.db.query(`UPDATE agent_hosts SET live_protocol = $2 WHERE id = $1`, [row.id, protocol]);
    socket.data.liveHost = { hostId: row.id.trim(), boxId: row.box_id.trim(), serverId: row.server_id.trim(), generation: Number(row.box_generation) } satisfies LiveHostInfo;
    next();
}

/** Who a browser socket is: the cookie session only, from an allowed origin. The error is what the handshake answers. */
async function browserIdentity(d: LiveAuthDeps, socket: Socket): Promise<{ error: string } | { userId: string; username: string; payload: ReturnType<typeof verifyToken> }> {
    const h = socket.handshake;
    // Only a browser watches: an Origin header is required, and the cookie session, never a bearer token
    if (!h.headers.origin || !originAllowed(h.headers) || !originSchemeMatches(h.headers, h.secure)) return { error: 'origin_not_allowed' };
    const token = sessionTokenFromHeaders(h.headers);
    if (!token) return { error: 'Authentication required' };
    let payload;
    try { payload = verifyToken(token, d.jwtSecret); } catch { return { error: 'Invalid token' }; }
    if (!payload.jti) return { error: 'Invalid token' };
    const limit = sessionLimitError(payload);
    if (limit) return { error: limit };
    if (await isTokenBlacklisted(payload.jti)) return { error: 'Token revoked' };
    const refused = await d.provenanceRefused(h.headers, { kind: 'user', id: payload.userId, serverId: null, boxId: null, generation: null, currentGeneration: null });
    if (refused) return { error: refused };
    const user = (await d.db.query(`SELECT username, account_status, token_version, bot FROM users WHERE id = $1`, [payload.userId])).rows[0];
    if (!user || user.bot || (payload.tokenVersion ?? 0) !== user.token_version) return { error: 'Token revoked' };
    if (user.account_status !== 'active') return { error: `account_${user.account_status}` };
    return { userId: payload.userId.trim(), username: user.username, payload };
}

/** The same fields the chat socket carries, so a logout, a password change or a suspension drops this socket too */
function carryAccount(socket: Socket, userId: string, payload: ReturnType<typeof verifyToken>): void {
    socket.data.userId = userId;
    socket.data.isBot = false;
    socket.data.tokenVersion = payload.tokenVersion ?? 0;
    socket.data.jti = payload.jti;
    socket.data.cookieSession = true;
    socket.data.tokenExpiresAt = sessionEndsAt(payload);
}

async function viewerHandshake(d: LiveAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const sessionId = (socket.handshake.auth as { sessionId?: unknown })?.sessionId;
    const who = await browserIdentity(d, socket);
    if ('error' in who) return next(new Error(who.error));
    const { userId, payload } = who;
    if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) { d.hub.refusedViewers++; return next(new Error('forbidden')); }
    // "No such session" and "not yours to watch" answer the same
    const role = await viewerRole(d.db, sessionId, userId);
    if (!role) { d.hub.refusedViewers++; return next(new Error('forbidden')); }
    // Caps: a person and a session can only hold so many open pages
    if (d.hub.viewerCount(sessionId, userId) >= MAX_VIEWERS_PER_USER || d.hub.viewerCount(sessionId) >= MAX_VIEWERS_PER_SESSION) { d.hub.refusedViewers++; return next(new Error('too_many_viewers')); }
    socket.data.liveView = { sessionId, userId, username: who.username, role, sessionEndsMs: Number(sessionEndsAt(payload)), jti: payload.jti, tokenVersion: payload.tokenVersion ?? 0 } satisfies LiveViewerInfo;
    carryAccount(socket, userId, payload);
    next();
}

/** The "my terminals" page's one socket. It names no session here: each screen is authorised when the page asks for it. */
async function previewHandshake(d: LiveAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const who = await browserIdentity(d, socket);
    if ('error' in who) return next(new Error(who.error));
    if (d.hub.userPreviewCount(who.userId) >= MAX_PREVIEW_SOCKETS_PER_USER) { d.hub.refusedViewers++; return next(new Error('too_many_viewers')); }
    socket.data.livePreview = { userId: who.userId, username: who.username, sessionEndsMs: Number(sessionEndsAt(who.payload)), jti: who.payload.jti, tokenVersion: who.payload.tokenVersion ?? 0 } satisfies LivePreviewInfo;
    carryAccount(socket, who.userId, who.payload);
    next();
}

export function liveConnection(hub: LiveHub, socket: Socket): void {
    if (socket.data.liveHost) { hub.registerHost(socket, socket.data.liveHost as LiveHostInfo); return; }
    const preview = socket.data.livePreview as LivePreviewInfo | undefined;
    if (preview) { hub.attachPreview(socket, preview); return; }
    const info = socket.data.liveView as LiveViewerInfo | undefined;
    if (info) hub.attachViewer(socket, info);
}
