import type { IncomingHttpHeaders } from 'node:http';
import { FastifyInstance } from 'fastify';
import { hashPassword } from '../auth/passwords';
import { deliverToken, sessionTokenFromHeaders, setSessionCookies } from '../auth/session-cookie';
import { extractToken, generateSessionToken, verifyToken } from '../auth/tokens';
import { credentialSchema } from './passkeys';
import { passkeyReauth, passwordReauth, reauthPasskeyOptions } from './account-deletion';

/**
 * Changing your own password (docs/account-password.md). People only. It needs the current
 * password or one of the account's passkeys on this address, so someone who signs in with a
 * passkey and no longer knows the password can still set a new one. Every other session of the
 * account ends; the one that made the change gets a new session.
 *
 * Without either, the person who runs the install resets it there: install/reset-password.sh.
 */
export async function accountPasswordRoutes(app: FastifyInstance) {
    // POST /users/@me/password/passkey-options → { flowId, options } for a passkey assertion
    // that PUT /users/@me/password accepts instead of the current password
    app.post('/users/@me/password/passkey-options', {
        config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    }, async (request, reply) => {
        if (request.isBot || !request.userId) return reply.status(403).send({ error: 'forbidden' });
        return reauthPasskeyOptions(request, reply);
    });

    // PUT /users/@me/password { newPassword, password | passkey } → 200 { changed, accessToken? }
    app.put('/users/@me/password', {
        config: { rateLimit: { max: 5, timeWindow: '15 minutes' } },
        schema: {
            body: {
                type: 'object',
                required: ['newPassword'],
                additionalProperties: false,
                anyOf: [{ required: ['password'] }, { required: ['passkey'] }],
                properties: {
                    // The same bounds as POST /auth/register
                    newPassword: { type: 'string', minLength: 8, maxLength: 1024 },
                    password: { type: 'string', minLength: 1, maxLength: 1024 },
                    passkey: {
                        type: 'object',
                        required: ['flowId', 'response'],
                        additionalProperties: false,
                        properties: {
                            flowId: { type: 'string', minLength: 1, maxLength: 64 },
                            response: credentialSchema,
                        },
                    },
                },
            },
        },
    }, async (request, reply) => {
        if (request.isBot || !request.userId) return reply.status(403).send({ error: 'forbidden' });
        const body = request.body as { newPassword: string; password?: string; passkey?: { flowId: string; response: any } };
        const db = request.dbClient!;
        const userId = request.userId.trim();

        const user = (await db.query('SELECT password_hash FROM users WHERE id = $1 AND NOT bot', [userId])).rows[0];
        if (!user) return reply.status(401).send({ error: 'Invalid token' });

        const reauth = body.passkey
            ? await passkeyReauth(request, userId, body.passkey)
            : await passwordReauth(app, request, userId, user.password_hash, body.password!);
        if (reauth !== 'ok') {
            if (reauth === 'locked') return reply.status(429).send({ error: 'too_many_attempts' });
            if (reauth === 'unavailable') return reply.status(503).send({ error: 'login_unavailable' });
            return reply.status(403).send({ error: reauth });
        }

        // A new token version ends every session issued before this moment, this one included;
        // the caller gets a fresh one below.
        const updated = await db.query(
            'UPDATE users SET password_hash = $2, token_version = token_version + 1 WHERE id = $1 AND NOT bot RETURNING token_version',
            [userId, await hashPassword(body.newPassword)]
        );
        if (!updated.rows.length) return reply.status(401).send({ error: 'Invalid token' });
        const tokenVersion: number = updated.rows[0].token_version;
        request.gatewayAccessChanged = true;
        request.log.info({ userId, by: body.passkey ? 'passkey' : 'password' }, 'password changed');

        // The caller keeps a session. A browser's cookie session keeps its id (jti) and its
        // sign-in time, as a sliding renewal does, so its CSRF token and its 30-day cap are
        // unchanged; a header token is replaced by a new one.
        const old = ownToken(request.headers, app.jwtSecret);
        let fresh: { jti?: string; exp?: number } = {};
        let issued: { accessToken?: string } = {};
        if (request.cookieAuth && old?.jti) {
            const renewed = generateSessionToken({ userId, tokenVersion }, app.jwtSecret, { jti: old.jti, authTime: old.authTime ?? old.iat });
            setSessionCookies(reply, renewed.token, renewed.jti, renewed.exp, app.jwtSecret);
            fresh = { jti: renewed.jti };
        } else {
            issued = deliverToken(request, reply, { userId, tokenVersion }, app.jwtSecret);
            if (issued.accessToken) {
                const p = verifyToken(issued.accessToken, app.jwtSecret);
                fresh = { jti: p.jti, exp: p.exp };
            }
        }

        // The sockets this same session has open move to the new version with it, once the
        // change is committed and before the re-check that ends every other session's sockets:
        // otherwise that re-check would end them as revoked and sign out the page that just
        // changed the password. An open live terminal view of this session is carried the same way.
        if (old?.jti && app.io) {
            const oldJti = old.jti;
            (request.beforeGatewayRefresh ??= []).push(() => {
                for (const socket of app.io.sockets.sockets.values()) {
                    const d = socket.data;
                    if (!d.isBot && d.userId?.trim() === userId && d.jti === oldJti) {
                        d.tokenVersion = tokenVersion;
                        if (fresh.jti) d.jti = fresh.jti;
                        if (fresh.exp && !d.cookieSession) d.tokenExpiresAt = fresh.exp * 1000;
                    }
                    const view = d.liveView;
                    if (view && view.userId?.trim() === userId && view.jti === oldJti) {
                        view.tokenVersion = tokenVersion;
                        if (fresh.jti) view.jti = fresh.jti;
                    }
                    // ...and the "my terminals" page of this session (its one preview socket) the same way
                    const preview = d.livePreview;
                    if (preview && preview.userId?.trim() === userId && preview.jti === oldJti) {
                        preview.tokenVersion = tokenVersion;
                        if (fresh.jti) preview.jti = fresh.jti;
                    }
                }
            });
        }
        return reply.send({ changed: true, ...issued });
    });
}

/** The verified token this request was made with (header or session cookie); null if unreadable. */
function ownToken(headers: IncomingHttpHeaders, secret: string) {
    const raw = extractToken(headers.authorization) ?? sessionTokenFromHeaders(headers);
    if (!raw) return null;
    try {
        return verifyToken(raw, secret);
    } catch {
        return null;
    }
}
