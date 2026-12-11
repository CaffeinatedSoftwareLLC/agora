import { createHash, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import type { Socket } from 'socket.io';
import { generateUlid } from '../../utils/ulid';
import { verifyToken, sessionEndsAt, sessionLimitError } from '../../auth/tokens';
import { isTokenBlacklisted } from '../../auth/token-blacklist';
import { originAllowed, originSchemeMatches, sessionTokenFromHeaders } from '../../auth/session-cookie';
import type { ProvenanceCredential } from './provenance';
import type { ShellHub, ShellHostInfo, ShellBrowserInfo } from './shell-hub';
import { SHELL_PROTOCOL, shellRefusal, limitsOf, redeemTicket, shellBox } from './shell';

// ─── The handshake (called from src/gateway.ts) ───

export interface ShellAuthDeps {
    db: Pool;
    jwtSecret: string;
    hub: ShellHub;
    /** The box provenance rule for the handshake; resolves to the refusal code or null. */
    provenanceRefused(headers: Record<string, string | string[] | undefined>, cred: ProvenanceCredential): Promise<string | null>;
}

/**
 * The relay secret is 256 random bits, so it is stored and compared as a SHA-256 digest (hex): guessing
 * is hopeless whatever the hash costs, and a fast hash means a wrong guess costs the hub nothing, so
 * there is no per-id failure limit for the agent (which knows its own host id) to use against the owner.
 */
const relaySecretDigest = (secret: string): string => createHash('sha256').update(secret).digest('hex');
const relaySecretMatches = (secret: string, stored: string): boolean => {
    const a = Buffer.from(relaySecretDigest(secret), 'hex');
    const b = Buffer.from(stored, 'hex');
    return b.length === a.length && timingSafeEqual(a, b);
};

/** The relay credential: `ar_<hostId>.<secret>`. A host token (`ah_`) does not parse. */
const RELAY_TOKEN = /^ar_([0-9A-HJKMNP-TV-Z]{26})\.(.+)$/;
const intOrNull = (v: unknown) => v === null || v === undefined ? null : Number(v);

/** Is this handshake one of the terminal's? Decided on `auth.type` alone, before any other path reads it. */
export const isShellHandshake = (auth: unknown) => {
    const t = (auth as { type?: unknown } | undefined)?.type;
    return t === 'shell' || t === 'relay';
};

/**
 * Authenticate a terminal socket. Every refusal is a fixed code in the Error message (the client
 * shows it) and nothing else: no detail of what was wrong with the ticket.
 */
export async function shellHandshake(d: ShellAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const type = (socket.handshake.auth as { type?: string })?.type;
    try {
        if (type === 'relay') return await relayHandshake(d, socket, next);
        return await browserHandshake(d, socket, next);
    } catch {
        return next(new Error('Invalid token'));
    }
}

async function relayHandshake(d: ShellAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const auth = socket.handshake.auth as { token?: unknown; shellProtocol?: unknown };
    const m = typeof auth.token === 'string' ? RELAY_TOKEN.exec(auth.token) : null;
    if (!m) return next(new Error('Malformed relay token'));
    // The relay credential only: the host token's hash is never consulted here
    const row = (await d.db.query(
        `SELECT h.id, h.server_id, h.relay_secret_hash, h.kind, h.box_id, h.box_generation, b.generation AS box_current_generation, b.desired_state
         FROM agent_hosts h LEFT JOIN agent_boxes b ON b.id = h.box_id
         WHERE h.id = $1 AND h.revoked_at IS NULL`, [m[1]]
    )).rows[0];
    if (!row || !row.relay_secret_hash || !relaySecretMatches(m[2], row.relay_secret_hash)) { return next(new Error('Invalid relay token')); }
    const refused = await d.provenanceRefused(socket.handshake.headers, {
        kind: 'relay', id: row.id.trim(), serverId: row.server_id.trim(), boxId: row.box_id?.trim() || null,
        generation: intOrNull(row.box_generation), currentGeneration: intOrNull(row.box_current_generation),
    });
    if (refused) return next(new Error(refused));
    // Only a box's own relay takes part, and only while its box lives
    if (row.kind !== 'box' || !row.box_id || row.desired_state === 'deleted') return next(new Error('box_hosts_only'));
    const protocol = Number.isInteger(auth.shellProtocol) ? Math.min(auth.shellProtocol as number, SHELL_PROTOCOL) : 0;
    if (protocol < SHELL_PROTOCOL) return next(new Error('unsupported_protocol'));
    // The agent cannot read the relay credential, but a second socket while the real relay is
    // connected is still refused, audited and announced, and any open terminal is closed
    // (shell-hub.ts registerHost): defence in depth for a leak by any other road
    if (d.hub.hostConnected(row.box_id.trim(), Number(row.box_generation))) {
        d.hub.hostConflict({ boxId: row.box_id.trim(), serverId: row.server_id.trim() }, 'handshake');
        return next(new Error('host_already_connected'));
    }
    await d.db.query(`UPDATE agent_hosts SET shell_protocol = $2 WHERE id = $1`, [row.id, protocol]);
    socket.data.shellHost = { hostId: row.id.trim(), boxId: row.box_id.trim(), serverId: row.server_id.trim(), generation: Number(row.box_generation) } satisfies ShellHostInfo;
    next();
}

async function browserHandshake(d: ShellAuthDeps, socket: Socket, next: (err?: Error) => void): Promise<void> {
    const h = socket.handshake;
    const ticket = (h.auth as { ticket?: unknown })?.ticket;
    // A browser always sends Origin on a WebSocket handshake, and it must be this site's. Unlike the
    // chat socket, a handshake without one is refused: only a browser opens a terminal.
    if (!h.headers.origin || !originAllowed(h.headers) || !originSchemeMatches(h.headers, h.secure)) return next(new Error('origin_not_allowed'));
    // The cookie session only: a bearer token, a bot token or a host token never opens a terminal
    const token = sessionTokenFromHeaders(h.headers);
    if (!token) return next(new Error('Authentication required'));
    let payload;
    try { payload = verifyToken(token, d.jwtSecret); } catch { return next(new Error('Invalid token')); }
    if (!payload.jti) return next(new Error('Invalid token'));
    const limit = sessionLimitError(payload);
    if (limit) return next(new Error(limit));
    if (await isTokenBlacklisted(payload.jti)) return next(new Error('Token revoked'));
    // A person's login never works through a box's edge
    const refused = await d.provenanceRefused(h.headers, { kind: 'user', id: payload.userId, serverId: null, boxId: null, generation: null, currentGeneration: null });
    if (refused) return next(new Error(refused));
    const user = (await d.db.query(`SELECT account_status, token_version, bot FROM users WHERE id = $1`, [payload.userId])).rows[0];
    if (!user || user.bot || (payload.tokenVersion ?? 0) !== user.token_version) return next(new Error('Token revoked'));
    if (user.account_status !== 'active') return next(new Error(`account_${user.account_status}`));
    const userId = payload.userId.trim();

    const refuse = async (code: string, boxId: string | null, serverId: string | null) => {
        await shellRefusal(d.db, { serverId, actorId: userId, boxId, code, via: 'socket' }).catch(() => {});
        return next(new Error(code));
    };
    // Redeemed first, so a probe can't tell a wrong ticket from a ticket for another box or person
    const redeemed = await redeemTicket(d.db, typeof ticket === 'string' ? ticket : '', { userId, jti: payload.jti });
    // A ticket that does not redeem has no box and no owner to attach a row to, and anyone signed in can
    // try: it is counted, not written down
    if (!redeemed) { d.hub.refusedTickets++; return next(new Error('ticket_invalid')); }

    const box = await shellBox(d.db, redeemed.boxId);
    if (!box || box.desired_state === 'deleted') return refuse('box_not_found', redeemed.boxId, null);
    // Ownership again, at redemption: the ticket was issued to an owner, not to whoever holds it now
    if (box.owner_id?.trim() !== userId) return refuse('forbidden', redeemed.boxId, box.server_id.trim());
    if (box.generation !== redeemed.generation || box.state !== 'running' || box.desired_state !== 'running' || box.revoked_at) {
        return refuse('box_not_ready', redeemed.boxId, box.server_id.trim());
    }
    if (!d.hub.hostConnected(redeemed.boxId, box.generation)) return refuse(Number(box.shell_protocol) >= SHELL_PROTOCOL ? 'box_not_ready' : 'box_needs_update', redeemed.boxId, box.server_id.trim());

    const sessionId = generateUlid();
    try {
        await d.db.query(
            `INSERT INTO box_shell_sessions (id, box_id, server_id, opened_by, generation) VALUES ($1, $2, $3, $4, $5)`,
            [sessionId, redeemed.boxId, box.server_id.trim(), userId, box.generation]
        );
    } catch (err: any) {
        // The unique index: another terminal is open on this box
        if (err?.code === '23505') return refuse('terminal_in_use', redeemed.boxId, box.server_id.trim());
        throw err;
    }
    socket.data.shell = {
        sessionId, boxId: redeemed.boxId, serverId: box.server_id.trim(), userId, generation: box.generation, limits: limitsOf(box),
    } satisfies ShellBrowserInfo;
    // The same fields the chat socket carries, so a logout, a password change or a suspension drops this socket too
    socket.data.userId = userId;
    socket.data.isBot = false;
    socket.data.tokenVersion = payload.tokenVersion ?? 0;
    socket.data.jti = payload.jti;
    socket.data.cookieSession = true;
    socket.data.tokenExpiresAt = sessionEndsAt(payload);
    next();
}

/** After the handshake: hand the socket to the hub. */
export function shellConnection(hub: ShellHub, socket: Socket): void {
    if (socket.data.shellHost) { hub.registerHost(socket, socket.data.shellHost as ShellHostInfo); return; }
    const info = socket.data.shell as ShellBrowserInfo | undefined;
    if (info) hub.attachBrowser(socket, info, Number(socket.data.tokenExpiresAt));
}
