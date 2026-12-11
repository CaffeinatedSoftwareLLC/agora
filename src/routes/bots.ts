import { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { generateUlid } from '../utils/ulid';
import { isServerOwner, OWNER_ONLY_ERROR } from '../lib/direct-agents';
import { generateBotToken } from '../auth/bot-tokens';
import { Permissions, computePermissions } from '../permissions';
import { getRedis } from '../auth/token-blacklist';
import { usernameTaken } from '../lib/usernames';
import { canViewChannel, checkChannelPermissions } from '../lib/channel-access';
import { asService } from '../lib/agent-sessions';
import { endTerminalForChannel } from '../lib/terminal-sessions';
import { MAX_LIMIT, hopLimitOf } from '../lib/agent-budget-notice';
import { botSelfRoutes } from './bot-self';
import type { PoolClient } from 'pg';

const AVATAR_URL_MAX_LENGTH = 50_000; // 50KB string limit
const AVATAR_DATA_URI_RE = /^data:image\/(png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;
const ULID_PATTERN = '^[0-9A-HJKMNP-TV-Z]{26}$';

/**
 * Does an agent posting with this token count as `userId` for the plan-owner rule's owner bots
 * (docs/provider-terms.md; the token part of ownerBotOf in src/lib/provider-terms.ts): a live
 * personal or invite token on a bot `userId` owns, that no other person made (made by `userId`,
 * or no recorded maker). An agent host's or box's token counts only in runs only the owner can
 * have caused, which depends on the bot's sessions at the time (the UI says so), and a model
 * agent's token never does. Expects the bot_tokens row with the bot's bot_owner_id.
 */
function tokenCountsAs(r: { revoked_at: unknown; purpose: string; created_by: string | null; bot_owner_id: string | null }, userId: string): boolean {
    return !r.revoked_at && (r.purpose === 'personal' || r.purpose === 'invite')
        && r.bot_owner_id?.trim() === userId && (!r.created_by || r.created_by.trim() === userId);
}

function isValidAvatarUrl(value: string): boolean {
    if (value.length > AVATAR_URL_MAX_LENGTH) return false;
    return AVATAR_DATA_URI_RE.test(value);
}

/**
 * Load permission context and compute permissions for a user in a server.
 * Same pattern used in files.ts.
 */
export async function loadAndComputePermissions(db: PoolClient, userId: string, serverId: string): Promise<bigint> {
    // Check server ownership first
    const serverRow = await db.query(
        'SELECT owner_id, everyone_role_id FROM servers WHERE id = $1',
        [serverId]
    );
    if (!serverRow.rows[0]) return 0n;

    const server = serverRow.rows[0];

    // Fetch user's assigned roles
    const memberRolesResult = await db.query(
        'SELECT role_id FROM member_roles WHERE server_id = $1 AND user_id = $2',
        [serverId, userId]
    );
    const roleIds = memberRolesResult.rows.map((r: any) => r.role_id.trim());

    // Fetch all roles for this server
    const allRolesResult = await db.query(
        'SELECT id, permissions FROM roles WHERE server_id = $1',
        [serverId]
    );
    const roles = new Map<string, { permissions: bigint }>();
    for (const r of allRolesResult.rows) {
        roles.set(r.id.trim(), { permissions: BigInt(r.permissions) });
    }

    return computePermissions({
        userId: userId.trim(),
        roleIds,
        server: {
            ownerId: server.owner_id.trim(),
            everyoneRoleId: server.everyone_role_id.trim(),
        },
        roles,
        channelRoleOverrides: new Map(),
        channelMemberOverride: undefined,
    });
}

/**
 * PreHandler: require ManageBots permission for /servers/:serverId/bots/* routes
 */
export async function requireManageBots(request: FastifyRequest, reply: FastifyReply) {
    if (request.isBot) {
        return reply.status(403).send({ error: 'Bots cannot manage other bots' });
    }
    const { serverId } = request.params as any;
    const userId = request.userId;
    const db = request.dbClient!;

    // Check server membership first
    const member = await db.query(
        'SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2',
        [serverId, userId]
    );
    if (member.rows.length === 0) {
        return reply.status(403).send({ error: 'Not a member of this server' });
    }

    const perms = await loadAndComputePermissions(db, userId, serverId);
    if (!(perms & Permissions.ManageBots) && !(perms & Permissions.Administrator)) {
        return reply.status(403).send({ error: 'Missing ManageBots permission' });
    }
}

/**
 * PreHandler: require ManageBots for /channels/:id/bots/:botId routes
 * Does channel→server lookup, DM rejection, cross-server bot check
 */
async function requireManageBotsForChannel(request: FastifyRequest, reply: FastifyReply) {
    if (request.isBot) {
        return reply.status(403).send({ error: 'Bots cannot manage other bots' });
    }
    const { id: channelId, botId } = request.params as any;
    const userId = request.userId;
    const db = request.dbClient!;

    // Look up which server this channel belongs to
    const channelRow = await db.query(
        'SELECT server_id FROM channels WHERE id = $1',
        [channelId]
    );
    if (!channelRow.rows[0]) {
        return reply.status(404).send({ error: 'Channel not found' });
    }

    // Reject DM/group DM channels
    if (!channelRow.rows[0].server_id) {
        return reply.status(400).send({ error: 'Bots cannot be added to DM channels' });
    }

    const serverId = channelRow.rows[0].server_id.trim();

    // Verify the bot exists and belongs to the same server
    const botRow = await db.query(
        'SELECT server_id FROM users WHERE id = $1 AND bot = true',
        [botId]
    );
    if (!botRow.rows[0]) {
        return reply.status(404).send({ error: 'Bot not found' });
    }
    if (botRow.rows[0].server_id.trim() !== serverId) {
        return reply.status(400).send({ error: 'Bot belongs to a different server' });
    }

    // Check membership
    const member = await db.query(
        'SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2',
        [serverId, userId]
    );
    if (member.rows.length === 0) {
        return reply.status(403).send({ error: 'Not a member of this server' });
    }

    const perms = await loadAndComputePermissions(db, userId, serverId);
    if (!(perms & Permissions.ManageBots) && !(perms & Permissions.Administrator)) {
        return reply.status(403).send({ error: 'Missing ManageBots permission' });
    }
    // ViewChannel and ManageBots in this channel, overrides included (as GET /channels/:id/bots):
    // the owner and Administrators hold both everywhere, others must see the channel they attach to
    const access = await checkChannelPermissions(db, channelId, userId, Permissions.ViewChannel | Permissions.ManageBots);
    if (!access.allowed) return reply.status(access.status!).send({ error: access.error });
}

/**
 * PreHandler: require ManageBots for /channels/:id/bot-config
 * Channel→server lookup, membership check, no botId needed.
 */
async function requireManageBotsForChannelConfig(request: FastifyRequest, reply: FastifyReply) {
    if (request.isBot) {
        return reply.status(403).send({ error: 'Bots cannot manage bot config' });
    }
    const { id: channelId } = request.params as any;
    const userId = request.userId;
    const db = request.dbClient!;

    const channelRow = await db.query(
        'SELECT server_id FROM channels WHERE id = $1',
        [channelId]
    );
    if (!channelRow.rows[0]) {
        return reply.status(404).send({ error: 'Channel not found' });
    }
    if (!channelRow.rows[0].server_id) {
        return reply.status(400).send({ error: 'Cannot configure bot settings on DM channels' });
    }

    const serverId = channelRow.rows[0].server_id.trim();

    const member = await db.query(
        'SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2',
        [serverId, userId]
    );
    if (member.rows.length === 0) {
        return reply.status(403).send({ error: 'Not a member of this server' });
    }

    const perms = await loadAndComputePermissions(db, userId, serverId);
    if (!(perms & Permissions.ManageBots) && !(perms & Permissions.Administrator)) {
        return reply.status(403).send({ error: 'Missing ManageBots permission' });
    }
    // ViewChannel and ManageBots in this channel, overrides included (as GET /channels/:id/bots):
    // the owner and Administrators hold both everywhere, others must see the channel they attach to
    const access = await checkChannelPermissions(db, channelId, userId, Permissions.ViewChannel | Permissions.ManageBots);
    if (!access.allowed) return reply.status(access.status!).send({ error: access.error });
}

export async function botRoutes(app: FastifyInstance) {
    // One channel-scoped query replaces the UI's per-server-bot detail fan-out.
    app.get('/channels/:id/bots', {
        schema: {
            params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' } } },
            querystring: { type: 'object', additionalProperties: false, properties: {
                all: { type: 'boolean', default: false }, q: { type: 'string', maxLength: 100 },
                after: { type: 'string', pattern: '^[0-9A-HJKMNP-TV-Z]{26}$' },
                limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 },
            } },
        },
    }, async (request, reply) => {
        if (request.isBot) return reply.status(403).send({ error: 'Bots cannot manage channel agents' });
        const { id: channelId } = request.params as { id: string };
        const db = request.dbClient!;
        const access = await checkChannelPermissions(db, channelId, request.userId, Permissions.ViewChannel | Permissions.ManageBots);
        if (!access.allowed) return reply.status(access.status!).send({ error: access.error });
        const channel = (await db.query('SELECT server_id FROM channels WHERE id = $1', [channelId])).rows[0];
        if (!channel?.server_id) return reply.status(400).send({ error: 'Channel agents require a server channel' });
        const { all = false, q = '', after, limit = 50 } = request.query as { all?: boolean; q?: string; after?: string; limit?: number };
        const result = await db.query(`SELECT u.id, u.username, (bca.bot_id IS NOT NULL) AS in_channel
            FROM users u LEFT JOIN bot_channel_access bca ON bca.bot_id = u.id AND bca.channel_id = $2
            WHERE u.bot = true AND u.server_id = $1 AND ($3::boolean OR bca.bot_id IS NOT NULL)
                AND u.username ILIKE $4 AND ($5::CHAR(26) IS NULL OR u.id > $5)
            ORDER BY u.id LIMIT $6`, [channel.server_id, channelId, all, `%${q.trim()}%`, after ?? null, limit + 1]);
        const bots = result.rows.slice(0, limit).map(row => ({ id: row.id.trim(), username: row.username, inChannel: row.in_channel === true }));
        const hasMore = result.rows.length > limit;
        return reply.send({ bots, hasMore, nextCursor: hasMore ? bots[bots.length - 1].id : null });
    });

    // ─── Bot accounts (human auth, requires ManageBots) ───

    // POST /servers/:serverId/bots → 201 { id, username, serverId }
    app.post('/servers/:serverId/bots', {
        preHandler: [requireManageBots],
        schema: {
            body: {
                type: 'object',
                required: ['username'],
                properties: {
                    username: { type: 'string', minLength: 1, maxLength: 32 },
                    avatarUrl: { type: 'string' },
                },
            },
        },
    }, async (request, reply) => {
        const { serverId } = request.params as any;
        const userId = request.userId;
        const db = request.dbClient!;
        const { username, avatarUrl } = request.body as any;

        if (avatarUrl !== undefined && avatarUrl !== null) {
            if (!isValidAvatarUrl(avatarUrl)) {
                return reply.status(400).send({ error: 'Invalid avatar URL. Must be a data:image URI (png, jpeg, webp, gif, svg+xml) under 50KB.' });
            }
        }

        const botId = generateUlid();

        if (await usernameTaken(db, username)) {
            return reply.status(409).send({ error: 'username_taken' });
        }

        try {
            await db.query(
                `INSERT INTO users (id, username, bot, bot_owner_id, server_id, avatar_url)
                 VALUES ($1, $2, true, $3, $4, $5)`,
                [botId, username, userId, serverId, avatarUrl || null]
            );
        } catch (err: any) {
            if (err.code === '23505') {
                return reply.status(409).send({ error: 'username_taken' });
            }
            throw err;
        }

        return reply.status(201).send({
            id: botId,
            username,
            serverId: serverId.trim(),
            ownerId: userId.trim(),
            bot: true,
            avatarUrl: avatarUrl || null,
        });
    });

    // GET /servers/:serverId/bots → 200 [{ id, username, ownerId, createdAt }]
    app.get('/servers/:serverId/bots', {
        preHandler: [requireManageBots],
    }, async (request, reply) => {
        const { serverId } = request.params as any;
        const db = request.dbClient!;

        const result = await db.query(
            `SELECT id, username, bot_owner_id, created_at, avatar_url, bot_paused_at, bot_paused_reason, runtime_access, bot_acts_as_owner
             FROM users
             WHERE bot = true AND server_id = $1
             ORDER BY created_at`,
            [serverId]
        );

        const bots = result.rows.map((r: any) => ({
            id: r.id.trim(),
            username: r.username,
            ownerId: r.bot_owner_id?.trim() || null,
            createdAt: r.created_at,
            avatarUrl: r.avatar_url || null,
            pausedAt: r.bot_paused_at,
            pausedReason: r.bot_paused_reason,
            runtimeAccess: r.runtime_access,
            actsAsOwner: r.bot_acts_as_owner !== false,
        }));

        return reply.status(200).send(bots);
    });

    // GET /servers/:serverId/bots/:id → 200 { id, username, ownerId, createdAt, canManageTokens, channels }
    app.get('/servers/:serverId/bots/:id', {
        preHandler: [requireManageBots],
    }, async (request, reply) => {
        const { serverId, id: botId } = request.params as any;
        const userId = request.userId;
        const db = request.dbClient!;

        const botRow = await db.query(
            `SELECT id, username, bot_owner_id, created_at, avatar_url, bot_acts_as_owner
             FROM users
             WHERE id = $1 AND bot = true AND server_id = $2`,
            [botId, serverId]
        );
        if (!botRow.rows[0]) {
            return reply.status(404).send({ error: 'Bot not found in this server' });
        }

        const bot = botRow.rows[0];
        const isOwner = bot.bot_owner_id?.trim() === userId.trim();
        let canManageTokens = isOwner;
        if (!isOwner) {
            const perms = await loadAndComputePermissions(db, userId, serverId);
            canManageTokens = !!(perms & Permissions.Administrator);
        }

        const channelsResult = await db.query(
            `SELECT c.id, c.name, c.channel_type, bca.can_direct
             FROM bot_channel_access bca
             JOIN channels c ON c.id = bca.channel_id
             WHERE bca.bot_id = $1`,
            [botId]
        );
        // Only channels the caller can see: a private channel's name is not for every ManageBots holder
        const visible = [];
        for (const c of channelsResult.rows) {
            if ((await canViewChannel(db, c.id.trim(), userId, false)).allowed) visible.push(c);
        }

        return reply.status(200).send({
            id: bot.id.trim(),
            username: bot.username,
            ownerId: bot.bot_owner_id?.trim() || null,
            createdAt: bot.created_at,
            avatarUrl: bot.avatar_url || null,
            actsAsOwner: bot.bot_acts_as_owner !== false,
            canManageTokens,
            channels: visible.map((c: any) => ({
                id: c.id.trim(),
                canDirect: c.can_direct === true,
                name: c.name,
                channelType: c.channel_type,
            })),
        });
    });

    // PATCH /servers/:serverId/bots/:id → 200 { id, username, avatarUrl }
    app.patch('/servers/:serverId/bots/:id', {
        preHandler: [requireManageBots],
        schema: {
            body: {
                type: 'object',
                properties: {
                    username: { type: 'string', minLength: 1, maxLength: 32 },
                    avatarUrl: { type: ['string', 'null'] },
                    // Acts with its owner's authority (migration 102, docs/provider-terms.md); its owner or the server owner sets it
                    actsAsOwner: { type: 'boolean' },
                },
            },
        },
    }, async (request, reply) => {
        const { serverId, id: botId } = request.params as any;
        const { username, avatarUrl, actsAsOwner } = request.body as any;
        const db = request.dbClient!;

        // Verify bot belongs to this server
        const botRow = await db.query(
            'SELECT id, username, avatar_url FROM users WHERE id = $1 AND bot = true AND server_id = $2',
            [botId, serverId]
        );
        if (!botRow.rows[0]) {
            return reply.status(404).send({ error: 'Bot not found in this server' });
        }

        if (actsAsOwner !== undefined) {
            const ownerRow = await db.query('SELECT bot_owner_id FROM users WHERE id = $1', [botId]);
            const botOwner = ownerRow.rows[0]?.bot_owner_id?.trim();
            if (botOwner !== request.userId.trim() && !await isServerOwner(db, serverId, request.userId)) {
                return reply.status(403).send({ error: 'owner_only' });
            }
            await db.query('UPDATE users SET bot_acts_as_owner = $2 WHERE id = $1', [botId, actsAsOwner]);
        }

        if (avatarUrl !== undefined && avatarUrl !== null) {
            if (!isValidAvatarUrl(avatarUrl)) {
                return reply.status(400).send({ error: 'Invalid avatar URL. Must be a data:image URI (png, jpeg, webp, gif, svg+xml) under 50KB.' });
            }
        }

        if (username) {
            if (await usernameTaken(db, username, botId)) {
                return reply.status(409).send({ error: 'username_taken' });
            }
            try {
                await db.query(
                    'UPDATE users SET username = $1 WHERE id = $2',
                    [username, botId]
                );
            } catch (err: any) {
                if (err.code === '23505') {
                    return reply.status(409).send({ error: 'username_taken' });
                }
                throw err;
            }
        }

        if (avatarUrl !== undefined) {
            await db.query(
                'UPDATE users SET avatar_url = $1 WHERE id = $2',
                [avatarUrl, botId]
            );
        }

        return reply.status(200).send({
            id: botId.trim(),
            username: username || botRow.rows[0].username,
            avatarUrl: avatarUrl !== undefined ? (avatarUrl || null) : (botRow.rows[0].avatar_url || null),
            ...(actsAsOwner !== undefined ? { actsAsOwner } : {}),
        });
    });

    // PATCH /servers/:serverId/bots/:id/pause → 200 { id, pausedAt, pausedReason }
    app.patch('/servers/:serverId/bots/:id/pause', {
        preHandler: [requireManageBots],
        schema: {
            body: {
                type: 'object',
                required: ['paused'],
                additionalProperties: false,
                properties: {
                    paused: { type: 'boolean' },
                    reason: { type: 'string', maxLength: 500 },
                },
            },
        },
    }, async (request, reply) => {
        const { serverId, id: botId } = request.params as any;
        const { paused, reason } = request.body as any;
        const db = request.dbClient!;

        const result = await db.query(
            `UPDATE users
             SET bot_paused_at = CASE WHEN $1::boolean THEN COALESCE(bot_paused_at, NOW()) ELSE NULL END,
                 bot_paused_reason = CASE WHEN $1::boolean THEN $2 ELSE NULL END
             WHERE id = $3 AND bot = true AND server_id = $4
             RETURNING id, bot_paused_at, bot_paused_reason`,
            [paused, reason ?? null, botId, serverId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Bot not found in this server' });
        }

        await db.query(
            `INSERT INTO audit_log (id, server_id, actor_id, action, target_type, target_id, reason)
             VALUES ($1, $2, $3, $4, 'bot', $5, $6)`,
            [generateUlid(), serverId, request.userId, paused ? 'bot_pause' : 'bot_resume', botId, reason ?? null]
        );

        const row = result.rows[0];
        return reply.status(200).send({
            id: row.id.trim(),
            pausedAt: row.bot_paused_at,
            pausedReason: row.bot_paused_reason,
        });
    });

    // DELETE /servers/:serverId/bots/:id → 200 { deleted: true }
    app.delete('/servers/:serverId/bots/:id', {
        preHandler: [requireManageBots],
    }, async (request, reply) => {
        const { serverId, id: botId } = request.params as any;
        const db = request.dbClient!;

        const result = await db.query(
            'DELETE FROM users WHERE id = $1 AND bot = true AND server_id = $2 RETURNING id',
            [botId, serverId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Bot not found in this server' });
        }

        return reply.status(200).send({ deleted: true });
    });

    // ─── Bot Token Management (human auth, bot owner or Administrator) ───

    // Inline preHandler: verify caller is a server member and either the bot's owner or an Administrator
    async function requireBotOwnerOrAdmin(request: FastifyRequest, reply: FastifyReply) {
        if (request.isBot) {
            return reply.status(403).send({ error: 'Bots cannot manage bot tokens' });
        }
        const { serverId, id: botId } = request.params as any;
        const userId = request.userId;
        const db = request.dbClient!;

        const member = await db.query(
            'SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2',
            [serverId, userId]
        );
        if (member.rows.length === 0) {
            return reply.status(403).send({ error: 'Not a member of this server' });
        }

        const botRow = await db.query(
            'SELECT bot_owner_id FROM users WHERE id = $1 AND bot = true AND server_id = $2',
            [botId, serverId]
        );
        if (!botRow.rows[0]) {
            return reply.status(404).send({ error: 'Bot not found in this server' });
        }

        const isOwner = botRow.rows[0].bot_owner_id?.trim() === userId.trim();
        if (!isOwner) {
            const perms = await loadAndComputePermissions(db, userId, serverId);
            if (!(perms & Permissions.Administrator)) {
                return reply.status(403).send({ error: 'Only the bot owner or an Administrator can manage tokens' });
            }
        }
    }

    // POST /servers/:serverId/bots/:id/tokens → 201 { tokenId, token, name }
    app.post('/servers/:serverId/bots/:id/tokens', {
        preHandler: [requireBotOwnerOrAdmin],
        schema: {
            body: {
                type: 'object',
                properties: {
                    name: { type: 'string', minLength: 1, maxLength: 100 },
                },
            },
        },
    }, async (request, reply) => {
        const { id: botId } = request.params as any;
        const { name } = (request.body as any) || {};
        const db = request.dbClient!;

        // Bot existence already verified by requireBotOwnerOrAdmin preHandler

        const { tokenId, secretHash, raw } = await generateBotToken();

        await db.query(
            `INSERT INTO bot_tokens (id, bot_id, secret_hash, name, created_by, purpose)
             VALUES ($1, $2, $3, $4, $5, 'personal')`,
            [tokenId, botId, secretHash, name || null, request.userId]
        );

        // Return the raw token ONCE — it cannot be retrieved later
        return reply.status(201).send({
            tokenId,
            token: raw,
            name: name || null,
        });
    });

    // GET /servers/:serverId/bots/:id/tokens → 200 [{ id, name, lastUsedAt, createdAt, revokedAt,
    //   boundClient, boundAt, lastUsedClient, lastUsedIp, lastUsedUserAgent, lastRefused,
    //   purpose, createdBy, createdByName, countsAsYou }]
    app.get('/servers/:serverId/bots/:id/tokens', {
        preHandler: [requireBotOwnerOrAdmin],
    }, async (request, reply) => {
        const { id: botId } = request.params as any;
        const db = request.dbClient!;
        const userId = request.userId.trim();

        // Bot existence already verified by requireBotOwnerOrAdmin preHandler

        const result = await db.query(
            `SELECT t.id, t.name, t.last_used_at, t.created_at, t.revoked_at, t.bound_client, t.bound_at,
                    t.last_used_client, t.last_used_ip, t.last_used_user_agent, t.last_refused_at, t.last_refused_client, t.last_refused_ip,
                    t.purpose, t.created_by, maker.username AS created_by_name, bot.bot_owner_id
             FROM bot_tokens t
             JOIN users bot ON bot.id = t.bot_id
             LEFT JOIN users maker ON maker.id = t.created_by
             WHERE t.bot_id = $1
             ORDER BY t.created_at`,
            [botId]
        );

        const tokens = result.rows.map((r: any) => ({
            id: r.id.trim(),
            name: r.name,
            lastUsedAt: r.last_used_at,
            createdAt: r.created_at,
            revokedAt: r.revoked_at,
            // What minted it and who (migration 090). countsAsYou: the plan-owner rule
            // (docs/provider-terms.md) counts an agent posting with this token as the caller
            purpose: r.purpose,
            createdBy: r.created_by?.trim() ?? null,
            createdByName: r.created_by ? (r.created_by_name ?? null) : null,
            countsAsYou: tokenCountsAs(r, userId),
            // Where it is used from, and the client it is bound to (#39, src/auth/token-binding.ts)
            boundClient: r.bound_client,
            boundAt: r.bound_at,
            lastUsedClient: r.last_used_client,
            lastUsedIp: r.last_used_ip,
            lastUsedUserAgent: r.last_used_user_agent,
            lastRefused: r.last_refused_at
                ? { at: r.last_refused_at, client: r.last_refused_client, ip: r.last_refused_ip }
                : null,
        }));

        return reply.status(200).send(tokens);
    });

    // DELETE /servers/:serverId/bots/:id/tokens/:tokenId/binding → 200 { cleared: true }
    // The next client that uses the token binds it again (an agent moved to another CLI).
    app.delete('/servers/:serverId/bots/:id/tokens/:tokenId/binding', {
        preHandler: [requireBotOwnerOrAdmin],
    }, async (request, reply) => {
        const { serverId, id: botId, tokenId } = request.params as any;
        const db = request.dbClient!;

        const result = await db.query(
            `UPDATE bot_tokens t SET bound_client = NULL, bound_at = NULL, last_refused_at = NULL,
                    last_refused_client = NULL, last_refused_ip = NULL
             FROM bot_tokens old
             WHERE t.id = $1 AND t.bot_id = $2 AND t.revoked_at IS NULL AND old.id = t.id
             RETURNING old.bound_client`,
            [tokenId, botId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Token not found or revoked' });
        }
        await db.query(
            `INSERT INTO audit_log (id, server_id, actor_id, action, target_type, target_id, changes)
             VALUES ($1, $2, $3, 'bot_token_binding_clear', 'bot', $4, $5)`,
            [generateUlid(), serverId, request.userId, botId, JSON.stringify({ tokenId, boundClient: result.rows[0].bound_client })]
        );

        return reply.status(200).send({ cleared: true });
    });

    // DELETE /servers/:serverId/bots/:id/tokens/:tokenId → 200 { revoked: true }
    app.delete('/servers/:serverId/bots/:id/tokens/:tokenId', {
        preHandler: [requireBotOwnerOrAdmin],
    }, async (request, reply) => {
        const { id: botId, tokenId } = request.params as any;
        const db = request.dbClient!;

        // Bot existence already verified by requireBotOwnerOrAdmin preHandler

        const result = await db.query(
            `UPDATE bot_tokens SET revoked_at = NOW()
             WHERE id = $1 AND bot_id = $2 AND revoked_at IS NULL
             RETURNING id`,
            [tokenId, botId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Token not found or already revoked' });
        }

        return reply.status(200).send({ revoked: true });
    });

    // ─── Bot Channel Assignment (human auth, requires ManageBots) ───

    // POST /channels/:id/bots/:botId → 201 { botId, channelId }
    app.post('/channels/:id/bots/:botId', {
        preHandler: [requireManageBotsForChannel],
    }, async (request, reply) => {
        const { id: channelId, botId } = request.params as any;
        const userId = request.userId;
        const db = request.dbClient!;

        try {
            await db.query(
                `INSERT INTO bot_channel_access (bot_id, channel_id, granted_by)
                 VALUES ($1, $2, $3)`,
                [botId, channelId, userId]
            );
        } catch (err: any) {
            if (err.code === '23505') {
                return reply.status(409).send({ error: 'Bot already has access to this channel' });
            }
            throw err;
        }

        return reply.status(201).send({
            botId: botId.trim(),
            channelId: channelId.trim(),
        });
    });

    // DELETE /channels/:id/bots/:botId → 200 { removed: true }
    // PUT /channels/:id/bots/:botId/direct → 200 { botId, channelId, canDirect }
    // Lets a bot give other agents instructions in this channel. The server owner's alone.
    app.put('/channels/:id/bots/:botId/direct', {
        preHandler: [requireManageBotsForChannel],
        schema: {
            body: {
                type: 'object',
                required: ['canDirect'],
                additionalProperties: false,
                properties: { canDirect: { type: 'boolean' } },
            },
        },
    }, async (request, reply) => {
        const { id: channelId, botId } = request.params as any;
        const { canDirect } = request.body as { canDirect: boolean };
        const db = request.dbClient!;

        const channel = await db.query('SELECT server_id FROM channels WHERE id = $1', [channelId]);
        const serverId = channel.rows[0]?.server_id?.trim();
        if (!serverId || !await isServerOwner(db, serverId, request.userId)) {
            return reply.status(403).send({ error: OWNER_ONLY_ERROR });
        }

        const result = await db.query(
            'UPDATE bot_channel_access SET can_direct = $1 WHERE bot_id = $2 AND channel_id = $3 RETURNING bot_id',
            [canDirect, botId, channelId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Bot has no access to this channel' });
        }

        return reply.status(200).send({ botId: botId.trim(), channelId: channelId.trim(), canDirect });
    });

    app.delete('/channels/:id/bots/:botId', {
        preHandler: [requireManageBotsForChannel],
    }, async (request, reply) => {
        const { id: channelId, botId } = request.params as any;
        const db = request.dbClient!;

        const result = await db.query(
            'DELETE FROM bot_channel_access WHERE bot_id = $1 AND channel_id = $2 RETURNING bot_id',
            [botId, channelId]
        );
        if (result.rows.length === 0) {
            return reply.status(404).send({ error: 'Bot does not have access to this channel' });
        }

        // End the bot's terminal session here (agent_sessions is written as the table owner), and
        // tell the channel's viewers; queued before the room leave so the bot's socket hears it too
        const ended = await asService(db, () => endTerminalForChannel(db, botId, channelId));
        request.pendingEvents = request.pendingEvents || [];
        for (const n of ended) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });

        // Eject bot sockets from the channel room after commit
        request.pendingEvents.push({
            event: '_leaveRoom',
            room: `user:${botId.trim()}`,
            data: { channelId: channelId.trim() },
        });

        return reply.status(200).send({ removed: true });
    });

    // ─── Channel Bot Config (human auth, requires ManageBots) ───

    // PATCH /channels/:id/bot-config → 200 { channelId, maxBotHops, maxThreadBotHops }
    app.patch('/channels/:id/bot-config', {
        preHandler: [requireManageBotsForChannelConfig],
        schema: {
            body: {
                type: 'object',
                minProperties: 1,
                additionalProperties: false,
                properties: {
                    // Bot messages in a row before the guard stops them; null (or 0, as in Agora 0.4.0 and earlier) turns it off
                    maxBotHops: { type: ['integer', 'null'], minimum: 0, maximum: MAX_LIMIT },
                    maxThreadBotHops: { type: ['integer', 'null'], minimum: 0, maximum: MAX_LIMIT },
                },
            },
        },
    }, async (request, reply) => {
        const { id: channelId } = request.params as any;
        const { maxBotHops, maxThreadBotHops } = request.body as any;
        const db = request.dbClient!;

        const result = await db.query(
            `UPDATE channels
             SET max_bot_hops = CASE WHEN $4::boolean THEN $1 ELSE max_bot_hops END,
                 max_thread_bot_hops = CASE WHEN $5::boolean THEN $2 ELSE max_thread_bot_hops END
             WHERE id = $3
             RETURNING max_bot_hops, max_thread_bot_hops`,
            [maxBotHops || null, maxThreadBotHops || null, channelId, maxBotHops !== undefined, maxThreadBotHops !== undefined]
        );

        // Clear stale Redis loop guard counters so new limits apply immediately
        try {
            const redis = getRedis();
            if (maxBotHops !== undefined) {
                await redis.del(`loopguard:${channelId}`);
            }
            if (maxThreadBotHops !== undefined) {
                let cursor = '0';
                do {
                    const [next, keys] = await redis.scan(cursor, 'MATCH', `loopguard:${channelId}:*`, 'COUNT', 100);
                    if (keys.length > 0) await redis.del(...keys);
                    cursor = next;
                } while (cursor !== '0');
            }
        } catch { /* Redis failure is non-fatal */ }

        const config = {
            channelId: channelId.trim(),
            maxBotHops: hopLimitOf(result.rows[0].max_bot_hops),
            maxThreadBotHops: hopLimitOf(result.rows[0].max_thread_bot_hops),
        };
        // Channel headers and loop-guard notices show the limits live
        request.pendingEvents ??= [];
        request.pendingEvents.push({ room: `channel:${config.channelId}`, event: 'ChannelBotConfig', data: config });
        return reply.status(200).send(config);
    });

    // POST /channels/:id/loop-guard/resume → 201 { messageId, scope, threadId, limit }
    // After the loop guard fires: reset its counter and post a notice that wakes the
    // waiting agents. Same permission as changing the limit, plus sight of the channel.
    app.post('/channels/:id/loop-guard/resume', {
        preHandler: [requireManageBotsForChannelConfig],
        schema: {
            params: { type: 'object', required: ['id'], properties: { id: { type: 'string', pattern: ULID_PATTERN } } },
            // No body at all (Fastify passes null) means the channel guard
            body: {
                type: ['object', 'null'],
                additionalProperties: false,
                properties: { threadId: { type: 'string', pattern: ULID_PATTERN } },
            },
        },
    }, async (request, reply) => {
        const { id: channelId } = request.params as { id: string };
        const { threadId } = (request.body ?? {}) as { threadId?: string };
        const userId = request.userId;
        const db = request.dbClient!;

        // Channel overrides count too: ManageBots denied here, or the channel hidden, refuses
        const view = await checkChannelPermissions(db, channelId, userId, Permissions.ViewChannel | Permissions.ManageBots);
        if (!view.allowed) return reply.status(view.status!).send({ error: view.error });

        if (threadId) {
            const parent = await db.query(
                'SELECT thread_id, thread_closed_at, deleted_at FROM messages WHERE id = $1 AND channel_id = $2',
                [threadId, channelId]
            );
            const row = parent.rows[0];
            if (!row || row.thread_id !== null || row.deleted_at) return reply.status(404).send({ error: 'thread_not_found' });
            if (row.thread_closed_at !== null) return reply.status(409).send({ error: 'Thread is closed' });
        }

        const limits = (await db.query('SELECT max_bot_hops, max_thread_bot_hops FROM channels WHERE id = $1', [channelId])).rows[0];
        const scope = threadId ? 'thread' : 'channel';
        const limit: number | null = hopLimitOf(threadId ? limits.max_thread_bot_hops : limits.max_bot_hops);

        // Same keys as the guards in messages.ts and threads.ts
        try {
            await getRedis().del(threadId ? `loopguard:${channelId.trim()}:${threadId}` : `loopguard:${channelId}`);
        } catch { /* Redis failure is non-fatal */ }

        const username = (await db.query('SELECT username FROM users WHERE id = $1', [userId])).rows[0]?.username ?? 'An admin';
        // Not "Loop guard: ...": agents read a line starting that way as the stop signal
        const content = `Agents may continue: ${username} resumed ${threadId ? 'this thread' : 'this channel'} after the loop guard`
            + (limit !== null ? ` (limit ${limit} bot ${threadId ? 'replies' : 'messages'} in a row).` : ' (loop guard off).');
        const systemData = { scope, threadId: threadId ?? null, limit, by: userId.trim() };
        const messageId = generateUlid();
        await db.query(
            `INSERT INTO messages (id, channel_id, author_id, content, system_event, system_data, thread_id)
             VALUES ($1, $2, NULL, $3, 'loop_guard_resume', $4, $5)`,
            [messageId, channelId, content, JSON.stringify(systemData), threadId ?? null]
        );

        const room = `channel:${channelId.trim()}`;
        request.pendingEvents ??= [];
        request.pendingEvents.push({
            room,
            event: 'Message',
            data: {
                id: messageId, content, authorId: null, authorUsername: null,
                channelId: channelId.trim(), createdAt: new Date().toISOString(),
                ...(threadId ? { threadId } : {}),
                systemEvent: 'loop_guard_resume', systemData,
            },
        });
        if (threadId) {
            const meta = await db.query(
                `UPDATE messages SET reply_count = reply_count + 1, last_reply_at = NOW()
                 WHERE id = $1 RETURNING reply_count, last_reply_at`,
                [threadId]
            );
            request.pendingEvents.push({
                room,
                event: 'ThreadMetadataUpdate',
                data: {
                    channelId: channelId.trim(), messageId: threadId,
                    replyCount: meta.rows[0].reply_count, lastReplyAt: meta.rows[0].last_reply_at, threadClosedAt: null,
                },
            });
        }
        request.pendingEvents.push({
            room,
            event: 'ChannelLoopGuard',
            data: { channelId: channelId.trim(), ...(threadId ? { threadId } : {}), paused: false },
        });

        return reply.status(201).send({ messageId, scope, threadId: threadId ?? null, limit });
    });

    await botSelfRoutes(app);
}
