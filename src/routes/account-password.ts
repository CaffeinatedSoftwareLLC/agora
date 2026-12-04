import type { IncomingHttpHeaders } from 'node:http';
import { FastifyInstance } from 'fastify';
import { hashPassword } from '../auth/passwords';
import { deliverToken, sessionTokenFromHeaders } from '../auth/session-cookie';
import { extractToken, verifyToken } from '../auth/tokens';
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
        // The sockets this same session has open move to the new version with it: the re-check that
        // follows the commit would otherwise end them as revoked, and the page that just changed
        // the password would be signed out. Every other session's sockets are ended by that re-check.
        // (Set before the commit: if the commit fails, these sockets are a version ahead and the
        // next re-check ends them, which costs a sign-in and nothing else.)
        const jti = ownJti(request.headers, app.jwtSecret);
        if (jti && app.io) {
            for (const socket of app.io.sockets.sockets.values()) {
                if (!socket.data.isBot && socket.data.userId?.trim() === userId && socket.data.jti === jti) {
                    socket.data.tokenVersion = updated.rows[0].token_version;
                }
            }
        }
        request.gatewayAccessChanged = true;
        request.log.info({ userId, by: body.passkey ? 'passkey' : 'password' }, 'password changed');
        return reply.send({
            changed: true,
            ...deliverToken(request, reply, { userId, tokenVersion: updated.rows[0].token_version }, app.jwtSecret),
        });
    });
}

/** The jti of the token this request was made with (header or session cookie); null if unreadable. */
function ownJti(headers: IncomingHttpHeaders, secret: string): string | null {
    const raw = extractToken(headers.authorization) ?? sessionTokenFromHeaders(headers);
    if (!raw) return null;
    try {
        return verifyToken(raw, secret).jti ?? null;
    } catch {
        return null;
    }
}
