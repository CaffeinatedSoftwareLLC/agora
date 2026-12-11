import { randomBytes } from 'crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { generateUlid } from '../utils/ulid';
import { canViewChannel } from '../lib/channel-access';
import { cannotDirect, isServerOwner, stampAuthority } from '../lib/direct-agents';
import { asService } from '../lib/agent-sessions';
import { hashClaimToken, type Notice } from '../lib/agent-runs';
import { cardUpdate } from '../lib/task-cards';
import { sanitizeMessageText } from '../lib/sanitize-text';
import {
    ISSUE_BODY_MAX, ISSUE_LIST_LIMIT, LIST_FRESH_MINUTES, REPO_PATTERN, commentFailed, commentPosted, issueDescription, issueUrlOk, validRepo,
    type ListedIssue,
} from '../lib/github-issues';
import { SCAN_LIMIT, applyLinkInfo, applyScan, linkInfoFailed, queueLinkInfo, scanFailed, type ScannedIssue } from '../lib/github-rules';
import { CommandError, profileByName } from './agent-commands';
import { cleanTitle, startCard } from './task-board';
import type { PoolClient } from 'pg';
import { ULID_SCHEMA } from './shared';

/**
 * GitHub issues bridge (docs/github-issues.md).
 *
 * - Linking a channel to a repository, and picking the host whose `gh` serves it: the server
 *   owner alone, because `gh` runs with the owner's own GitHub login on that machine.
 * - Listing open issues and importing one as a task card: people who may direct agents in
 *   the channel (the owner and directors), as for the task board's Check PR.
 * - Status comments on the issue: queued by the server when a card's pull request opens,
 *   merges or closes (src/lib/github-issues.ts reportToIssue), fixed text only.
 */

const LEASE_SECONDS = 90;

function emit(request: FastifyRequest, notices: Array<Notice | null>) {
    request.pendingEvents ??= [];
    for (const n of notices) if (n) request.pendingEvents.push({ room: `channel:${n.channelId}`, event: n.eventName ?? 'Message', data: n.event });
}

async function channelServer(db: PoolClient, channelId: string): Promise<string | null> {
    return (await db.query('SELECT server_id FROM channels WHERE id = $1', [channelId])).rows[0]?.server_id?.trim() ?? null;
}

async function readLink(db: PoolClient, channelId: string) {
    const row = (await db.query(
        `SELECT g.repo, btrim(g.host_id) AS host_id, h.name AS host_name, h.revoked_at, g.updated_at
         FROM channel_github_repos g JOIN agent_hosts h ON h.id = g.host_id WHERE g.channel_id = $1`, [channelId])).rows[0];
    return row ? { repo: row.repo, hostId: row.host_id, hostName: row.host_name, hostRevoked: !!row.revoked_at, updatedAt: row.updated_at } : null;
}

/** Issues from a finished list, with the card each one already became in this channel. */
async function listedIssues(db: PoolClient, channelId: string, repo: string, issues: ListedIssue[]) {
    const cards = (await db.query(
        `SELECT btrim(id) AS id, issue_number FROM task_cards WHERE channel_id = $1 AND lower(issue_repo) = lower($2) AND issue_number = ANY($3::int[])`,
        [channelId, repo, issues.map(i => i.number)])).rows;
    const byNumber = new Map(cards.map((c: any) => [Number(c.issue_number), c.id]));
    return issues.map(i => ({ ...i, cardId: byNumber.get(i.number) ?? null }));
}

/**
 * Queued GitHub work of a channel whose link changed: it never runs on the new repository or
 * host. A cancelled comment is said in its card's thread and retried by the next Check PR.
 */
async function cancelQueued(db: PoolClient, channelId: string): Promise<Notice[]> {
    const cancelled = (await db.query(`UPDATE github_commands SET status = 'failed', result = '{"error":"binding_changed"}', finished_at = NOW()
        WHERE channel_id = $1 AND status = 'queued' RETURNING *`, [channelId])).rows;
    const notices: Notice[] = [];
    for (const c of cancelled) if (c.action === 'issue_comment') notices.push(await commentFailed(db, c, 'binding_changed'));
    return notices;
}

export async function githubIssueRoutes(app: FastifyInstance) {
    const root = '/channels/:id/github';

    /** A person who can see the channel; with `manage`, one who may direct agents here. */
    async function denied(request: FastifyRequest, channelId: string, manage: boolean) {
        const db = request.dbClient!;
        if (request.isBot) return { status: 403, body: { error: 'people_only' } };
        if (!(await canViewChannel(db, channelId, request.userId, false)).allowed) return { status: 403, body: { error: 'forbidden' } };
        if (manage && !await stampAuthority(db, channelId, request.userId, false)) return { status: 403, body: await cannotDirect(db, channelId, request.userId) };
        return null;
    }

    // GET /channels/:id/github → { link: { repo, hostId, hostName, hostRevoked } | null, canLink, canImport }
    app.get(root, { schema: { params: { type: 'object', properties: { id: ULID_SCHEMA } } } }, async (request, reply) => {
        const { id: channelId } = request.params as any, db = request.dbClient!;
        const no = await denied(request, channelId, false);
        if (no) return reply.status(no.status).send(no.body);
        const serverId = await channelServer(db, channelId);
        if (!serverId) return reply.status(404).send({ error: 'channel_not_found' });
        const link = await asService(db, () => readLink(db, channelId));
        return reply.send({
            link,
            canLink: await isServerOwner(db, serverId, request.userId!),
            canImport: !!await stampAuthority(db, channelId, request.userId, false),
        });
    });

    // PUT /channels/:id/github { repo, hostId } → 200 { link }. The owner only.
    app.put(root, {
        schema: {
            params: { type: 'object', properties: { id: ULID_SCHEMA } },
            body: { type: 'object', additionalProperties: false, required: ['repo', 'hostId'], properties: {
                repo: { type: 'string', maxLength: 140, pattern: REPO_PATTERN }, hostId: ULID_SCHEMA,
            } },
        },
    }, async (request, reply) => {
        const { id: channelId } = request.params as any, b = request.body as { repo: string; hostId: string }, db = request.dbClient!;
        const notices: Notice[] = [];
        const no = await denied(request, channelId, false);
        if (no) return reply.status(no.status).send(no.body);
        if (!validRepo(b.repo)) return reply.status(400).send({ error: 'invalid_repo' });
        const serverId = await channelServer(db, channelId);
        if (!serverId) return reply.status(404).send({ error: 'channel_not_found' });
        if (!await isServerOwner(db, serverId, request.userId!)) return reply.status(403).send({ error: 'owner_only' });
        const link = await asService(db, async () => {
            const host = (await db.query('SELECT 1 FROM agent_hosts WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL', [b.hostId, serverId])).rows[0];
            if (!host) return null;
            const before = (await db.query('SELECT repo, host_id, repo_node_id FROM channel_github_repos WHERE channel_id = $1 FOR UPDATE', [channelId])).rows[0];
            if (before && (before.repo !== b.repo || before.host_id.trim() !== b.hostId)) notices.push(...await cancelQueued(db, channelId));
            // Another repository is another set of strangers, and another host is another machine with another gh login:
            // the automation starts off again. A repository linked again on the same host keeps its rule.
            const renamed = !!before && before.repo.toLowerCase() !== b.repo.toLowerCase();
            const reset = renamed || (!!before && before.host_id.trim() !== b.hostId);
            await db.query(
                `INSERT INTO channel_github_repos (channel_id, server_id, repo, host_id, linked_by) VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (channel_id) DO UPDATE SET repo = EXCLUDED.repo, host_id = EXCLUDED.host_id, linked_by = EXCLUDED.linked_by, updated_at = NOW()`,
                [channelId, serverId, b.repo, b.hostId, request.userId]);
            if (reset) await db.query(
                `UPDATE channel_github_repos SET import_mode = 'off', import_label = NULL, import_authors = '{}', import_since = NULL, autostart_profile_id = NULL,
                        autostart_open_ack = FALSE, autostart_max_per_check = NULL, comment_on_pickup = FALSE, last_check_status = NULL, last_checked_at = NULL, notice_log = '{}',
                        rule_version = rule_version + 1, gh_login = NULL, gh_login_checked_at = NULL, gh_login_error = NULL,
                        repo_node_id = CASE WHEN $2 THEN NULL ELSE repo_node_id END,
                        prev_repo = CASE WHEN $2 THEN $3 ELSE prev_repo END, prev_repo_node_id = CASE WHEN $2 THEN $4 ELSE prev_repo_node_id END
                 WHERE channel_id = $1`, [channelId, renamed, before?.repo ?? null, before?.repo_node_id ?? null]);
            // Ask the new host who its gh is and what the repository's id is
            if (!before || reset) await queueLinkInfo(db, channelId);
            return readLink(db, channelId);
        });
        if (!link) return reply.status(400).send({ error: 'host_not_found' });
        emit(request, notices);
        return reply.send({ link });
    });

    // DELETE /channels/:id/github → 204. Cards made from its issues keep their link.
    app.delete(root, { schema: { params: { type: 'object', properties: { id: ULID_SCHEMA } } } }, async (request, reply) => {
        const { id: channelId } = request.params as any, db = request.dbClient!;
        const no = await denied(request, channelId, false);
        if (no) return reply.status(no.status).send(no.body);
        const serverId = await channelServer(db, channelId);
        if (!serverId) return reply.status(404).send({ error: 'channel_not_found' });
        if (!await isServerOwner(db, serverId, request.userId!)) return reply.status(403).send({ error: 'owner_only' });
        const notices = await asService(db, async () => {
            const cancelled = await cancelQueued(db, channelId);
            await db.query('DELETE FROM channel_github_repos WHERE channel_id = $1', [channelId]);
            return cancelled;
        });
        emit(request, notices);
        return reply.status(204).send();
    });

    // POST /channels/:id/github/issues → 202 { id, status }: the host lists the open issues.
    // One list at a time per channel: a request while one is pending returns that one.
    app.post(`${root}/issues`, { schema: { params: { type: 'object', properties: { id: ULID_SCHEMA } } } }, async (request, reply) => {
        const { id: channelId } = request.params as any, db = request.dbClient!;
        const no = await denied(request, channelId, true);
        if (no) return reply.status(no.status).send(no.body);
        const r = await asService(db, async () => {
            const link = (await db.query(
                `SELECT g.* FROM channel_github_repos g JOIN agent_hosts h ON h.id = g.host_id
                 WHERE g.channel_id = $1 AND h.revoked_at IS NULL FOR UPDATE OF g`, [channelId])).rows[0];
            if (!link) return { status: 409, body: { error: 'no_repo_linked' } };
            const pending = (await db.query(
                `SELECT btrim(id) AS id, status FROM github_commands WHERE channel_id = $1 AND action = 'issue_list'
                 AND status IN ('queued', 'claimed') AND repo = $2 AND host_id = $3 ORDER BY id DESC LIMIT 1`,
                [channelId, link.repo, link.host_id])).rows[0];
            if (pending) return { status: 202, body: pending };
            const id = generateUlid();
            await db.query(
                `INSERT INTO github_commands (id, server_id, channel_id, host_id, requested_by, action, repo, payload)
                 VALUES ($1, $2, $3, $4, $5, 'issue_list', $6, $7)`,
                [id, link.server_id, channelId, link.host_id, request.userId, link.repo, { limit: ISSUE_LIST_LIMIT }]);
            return { status: 202, body: { id, status: 'queued' } };
        });
        return reply.status(r.status).send(r.body);
    });

    // GET /channels/:id/github/commands/:commandId → { id, action, status, repo, result } (issue lists only)
    app.get(`${root}/commands/:commandId`, {
        schema: { params: { type: 'object', properties: { id: ULID_SCHEMA, commandId: ULID_SCHEMA } } },
    }, async (request, reply) => {
        const { id: channelId, commandId } = request.params as any, db = request.dbClient!;
        const no = await denied(request, channelId, true);
        if (no) return reply.status(no.status).send(no.body);
        const out = await asService(db, async () => {
            const c = (await db.query(
                `SELECT btrim(id) AS id, action, status, repo, result FROM github_commands
                 WHERE id = $1 AND channel_id = $2 AND action = 'issue_list'`, [commandId, channelId])).rows[0];
            if (!c) return null;
            const result = c.result ?? null;
            if (c.status === 'succeeded' && Array.isArray(result?.issues)) result.issues = await listedIssues(db, channelId, c.repo, result.issues);
            return { ...c, result };
        });
        return out ? reply.send(out) : reply.status(404).send({ error: 'not_found' });
    });

    // POST /channels/:id/github/issues/import { commandId, number, profile?, start? } → 201 { action, card }
    // The issue's title, text and link come from the host's list, never from the request.
    app.post(`${root}/issues/import`, {
        schema: {
            params: { type: 'object', properties: { id: ULID_SCHEMA } },
            body: { type: 'object', additionalProperties: false, required: ['commandId', 'number'], properties: {
                commandId: ULID_SCHEMA, number: { type: 'integer', minimum: 1, maximum: 2147483647 },
                profile: { type: ['string', 'null'], minLength: 1, maxLength: 32 }, start: { type: 'boolean' },
            } },
        },
    }, async (request, reply) => {
        const { id: channelId } = request.params as any, b = request.body as any, db = request.dbClient!;
        const no = await denied(request, channelId, true);
        if (no) return reply.status(no.status).send(no.body);
        if (b.start && !b.profile) return reply.status(400).send({ error: 'no_assignee' });
        const notices: Notice[] = [];
        try {
            const r = await asService(db, async () => {
                const list = (await db.query(
                    `SELECT repo, result, finished_at > NOW() - make_interval(mins => $3) AS fresh FROM github_commands
                     WHERE id = $1 AND channel_id = $2 AND action = 'issue_list' AND status = 'succeeded'`,
                    [b.commandId, channelId, LIST_FRESH_MINUTES])).rows[0];
                if (!list) throw new CommandError(404, { error: 'issue_list_not_found' });
                if (!list.fresh) throw new CommandError(409, { error: 'issue_list_stale' });
                // Listed before the channel was linked to another repository: list again
                const linked = (await db.query('SELECT repo FROM channel_github_repos WHERE channel_id = $1', [channelId])).rows[0];
                if (!linked || linked.repo.toLowerCase() !== list.repo.toLowerCase()) throw new CommandError(409, { error: 'issue_list_stale' });
                const issue = (list.result?.issues ?? []).find((i: ListedIssue) => i.number === b.number) as ListedIssue | undefined;
                if (!issue) throw new CommandError(404, { error: 'issue_not_in_list' });
                const profileId = b.profile ? (await profileByName(db, channelId, b.profile)).id.trim() : null;
                const exists = (await db.query(
                    `SELECT btrim(id) AS id FROM task_cards WHERE channel_id = $1 AND lower(issue_repo) = lower($2) AND issue_number = $3`,
                    [channelId, list.repo, issue.number])).rows[0];
                if (exists) throw new CommandError(409, { error: 'issue_already_imported', cardId: exists.id });
                const taskId = generateUlid();
                const title = cleanTitle(issue.title) || `Issue #${issue.number}`;
                await db.query(
                    `INSERT INTO task_cards (id, server_id, channel_id, title, description, status, profile_id, created_by, issue_repo, issue_number, issue_url)
                     SELECT $1, c.server_id, c.id, $3, $4, 'todo', $5, $6, $7, $8, $9 FROM channels c WHERE c.id = $2`,
                    [taskId, channelId, title.slice(0, 200), sanitizeMessageText(issueDescription(issue)), profileId, request.userId,
                     list.repo, issue.number, issueUrlOk(issue.url, issue.number) ? issue.url : null]);
                // By hand always wins over "do not bring it back": the issue is a live card again
                await db.query(
                    `INSERT INTO github_issue_imports (channel_id, issue_repo, issue_number, card_id, source) VALUES ($1, lower($2), $3, $4, 'manual')
                     ON CONFLICT (channel_id, issue_repo, issue_number) DO UPDATE SET card_id = EXCLUDED.card_id, source = 'manual'`,
                    [channelId, list.repo, issue.number, taskId]);
                let action = 'created';
                if (b.start) {
                    const who = (await db.query('SELECT username FROM users WHERE id = $1', [request.userId])).rows[0]?.username ?? 'someone';
                    action = (await startCard(db, channelId, taskId, request.userId!, who, notices)).action;
                }
                const update = await cardUpdate(db, taskId);
                notices.push(update!);
                return { status: 201, body: { action, card: update!.event.card } };
            });
            emit(request, notices);
            return reply.status(r.status).send(r.body);
        } catch (err: any) {
            if (err instanceof CommandError) return reply.status(err.status).send(err.body);
            if (err.code === '23505' && err.constraint === 'idx_task_cards_issue') return reply.status(409).send({ error: 'issue_already_imported' });
            if (err.code === '23505') return reply.status(409).send({ error: 'session_live' });
            throw err;
        }
    });

    // ─── Host routes (AgentHost token) ───

    // GET /agent-hosts/@me/github-commands/next → 200 { id, claimToken, action, repo, payload } | 204
    app.get('/agent-hosts/@me/github-commands/next', async (request, reply) => {
        const db = request.dbClient!, host = request.agentHost!;
        const notices: Notice[] = [];
        // `?v=2`: this host knows issue_scan (automatic import). An older host never asks and is never offered one
        const knowsScan = (request.query as any)?.v === '2';
        const r = await asService(db, async () => {
            if (!(await db.query('SELECT 1 FROM agent_hosts WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL FOR SHARE', [host.id, host.serverId])).rows.length)
                return { status: 401, body: { error: 'host_revoked' } };
            if (knowsScan) await db.query('UPDATE agent_hosts SET github_scan_seen_at = NOW() WHERE id = $1', [host.id]);
            // A claim the host never answered: a list is asked again by the person; a comment may
            // have posted, so it is said in the card's thread and not retried
            // Any host of the server expires them, so a dead host's claims don't wait for it to return
            const expired = (await db.query(`UPDATE github_commands SET status = 'failed', result = '{"error":"host_timeout"}', finished_at = NOW()
                WHERE server_id = $1 AND status = 'claimed' AND lease_until < NOW() RETURNING *`, [host.serverId])).rows;
            for (const c of expired) {
                if (c.action === 'issue_comment') notices.push(await commentFailed(db, c, 'host_timeout'));
                if (c.action === 'issue_scan') await scanFailed(db, c, 'host_timeout', notices);
                if (c.action === 'link_info') await linkInfoFailed(db, c, 'host_timeout');
            }
            const candidates = (await db.query(
                `SELECT * FROM github_commands WHERE host_id = $1 AND server_id = $2 AND status = 'queued' AND ($3 OR action NOT IN ('issue_scan', 'link_info'))
                 ORDER BY id LIMIT 20 FOR UPDATE SKIP LOCKED`,
                [host.id, host.serverId, knowsScan])).rows;
            for (const c of candidates) {
                // Every call runs only on the host the owner linked, for the repository still linked to
                // the channel; a list also only for someone who may still direct agents there
                const link = (await db.query('SELECT repo, host_id FROM channel_github_repos WHERE channel_id = $1', [c.channel_id])).rows[0];
                const bound = link && link.repo.toLowerCase() === c.repo.toLowerCase() && link.host_id.trim() === host.id;
                // A scan also needs its rule still on; one a person asked for (Check now) needs that person still directing
                const ruleOn = c.action !== 'issue_scan' || (await db.query(`SELECT 1 FROM channel_github_repos WHERE channel_id = $1 AND import_mode <> 'off'`, [c.channel_id])).rows.length > 0;
                const ok = bound && ruleOn && (c.action === 'issue_comment' || c.action === 'link_info'
                    || (c.requested_by ? await stampAuthority(db, c.channel_id.trim(), c.requested_by.trim(), false) : c.action === 'issue_scan'));
                if (!ok) {
                    const error = c.action === 'issue_list' ? 'binding_or_authority_changed' : !ruleOn ? 'rule_off' : 'binding_changed';
                    await db.query(`UPDATE github_commands SET status = 'failed', result = $2, finished_at = NOW() WHERE id = $1`, [c.id, { error }]);
                    if (c.action === 'issue_comment') notices.push(await commentFailed(db, c, error));
                    if (c.action === 'issue_scan' && error !== 'rule_off') await scanFailed(db, c, error, notices);
                    continue;
                }
                const token = randomBytes(32).toString('hex');
                await db.query(`UPDATE github_commands SET status = 'claimed', claim_token_hash = $2, lease_until = NOW() + make_interval(secs => $3) WHERE id = $1`,
                    [c.id, hashClaimToken(token), LEASE_SECONDS]);
                return { status: 200, body: { id: c.id.trim(), claimToken: token, action: c.action, repo: c.repo, payload: c.payload } };
            }
            return { status: 204, body: undefined };
        });
        emit(request, notices);
        return r.body === undefined ? reply.status(r.status).send() : reply.status(r.status).send(r.body);
    });

    // POST /agent-hosts/@me/github-commands/:commandId/result { claimToken, success, result } → 200 { ok }
    app.post('/agent-hosts/@me/github-commands/:commandId/result', {
        schema: {
            params: { type: 'object', properties: { commandId: ULID_SCHEMA } },
            body: { type: 'object', additionalProperties: false, required: ['claimToken', 'success', 'result'], properties: {
                claimToken: { type: 'string', minLength: 10, maxLength: 200 }, success: { type: 'boolean' },
                result: { type: 'object', additionalProperties: false, properties: {
                    error: { type: 'string', pattern: '^[a-z][a-z_]{0,100}$' },
                    url: { type: 'string', maxLength: 2048 },
                    truncated: { type: 'boolean' },
                    // link_info: the login the host's gh is signed in as, and the repository's stable id
                    login: { type: 'string', maxLength: 64 }, repoId: { type: 'string', maxLength: 100 },
                    watched: { type: 'array', maxItems: 20, items: { type: 'object', additionalProperties: false, required: ['number', 'closed'],
                        properties: { number: { type: 'integer', minimum: 1, maximum: 2147483647 }, closed: { type: 'boolean' } } } },
                    issues: { type: 'array', maxItems: SCAN_LIMIT, items: {
                        type: 'object', additionalProperties: false, required: ['number', 'title', 'url', 'author', 'updatedAt', 'body'], properties: {
                            number: { type: 'integer', minimum: 1, maximum: 2147483647 }, title: { type: 'string', maxLength: 256 },
                            url: { type: 'string', maxLength: 2048 }, author: { type: 'string', maxLength: 64 },
                            updatedAt: { type: 'string', maxLength: 40 }, createdAt: { type: 'string', maxLength: 40 },
                            labels: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 50 } }, body: { type: 'string', maxLength: ISSUE_BODY_MAX + 1 },
                        },
                    } },
                } },
            } },
        },
    }, async (request, reply) => {
        const db = request.dbClient!, host = request.agentHost!, { commandId } = request.params as any, b = request.body as any;
        let notice: Notice | null = null;
        const scanNotices: Notice[] = [];
        const r = await asService(db, async () => {
            if (!(await db.query('SELECT 1 FROM agent_hosts WHERE id = $1 AND server_id = $2 AND revoked_at IS NULL FOR SHARE', [host.id, host.serverId])).rows.length)
                return { status: 401, body: { error: 'host_revoked' } };
            const c = (await db.query(`SELECT *, lease_until <= NOW() AS expired FROM github_commands WHERE id = $1 AND host_id = $2 AND server_id = $3 FOR UPDATE`,
                [commandId, host.id, host.serverId])).rows[0];
            if (!c) return { status: 404, body: { error: 'not_found' } };
            if (c.claim_token_hash !== hashClaimToken(b.claimToken)) return { status: 409, body: { error: 'stale_claim' } };
            if (['succeeded', 'failed'].includes(c.status)) return { status: 200, body: { ok: true, repeated: true } };
            if (c.status !== 'claimed' || c.expired) return { status: 409, body: { error: 'lease_expired' } };
            let result: any = b.success ? {} : { error: b.result.error ?? 'github_command_failed' };
            if (b.success && c.action === 'issue_list') {
                if (!Array.isArray(b.result.issues) || b.result.issues.length > ISSUE_LIST_LIMIT) return { status: 400, body: { error: 'invalid_issue_list' } };
                // Only issues whose link points where it should; text is cleaned as chat text is
                result = { issues: b.result.issues.filter((i: ListedIssue) => issueUrlOk(i.url, i.number)).map((i: ListedIssue) => ({
                    number: i.number, title: sanitizeMessageText(i.title).slice(0, 256), url: i.url, author: sanitizeMessageText(i.author).slice(0, 64),
                    updatedAt: i.updatedAt, body: sanitizeMessageText(i.body).slice(0, ISSUE_BODY_MAX + 1),
                })) };
            }
            if (c.action === 'issue_scan') {
                if (b.success) {
                    if (!Array.isArray(b.result.issues)) return { status: 400, body: { error: 'invalid_issue_list' } };
                    // Cleaned as a list is; the link must point at the issue, and a scan must say when it was opened
                    const issues: ScannedIssue[] = b.result.issues.filter((i: ScannedIssue) => issueUrlOk(i.url, i.number) && typeof i.createdAt === 'string').map((i: ScannedIssue) => ({
                        number: i.number, title: sanitizeMessageText(i.title).slice(0, 256), url: i.url, author: sanitizeMessageText(i.author).slice(0, 64),
                        updatedAt: i.updatedAt, createdAt: i.createdAt, body: sanitizeMessageText(i.body).slice(0, ISSUE_BODY_MAX + 1),
                        labels: Array.isArray(i.labels) ? i.labels.filter(l => typeof l === 'string').slice(0, 100) : [],
                    }));
                    result = await applyScan(db, c, { issues, watched: b.result.watched ?? [], truncated: !!b.result.truncated }, scanNotices);
                } else await scanFailed(db, c, result.error, scanNotices);
            }
            if (c.action === 'link_info') {
                if (b.success) await applyLinkInfo(db, c, b.result);
                else await linkInfoFailed(db, c, result.error);
            }
            if (b.success && c.action === 'issue_comment') {
                if (typeof b.result.url === 'string' && /^https:\/\/\S+$/.test(b.result.url)) result = { url: b.result.url };
                await commentPosted(db, c);
            }
            await db.query('UPDATE github_commands SET status = $2, result = $3, finished_at = NOW() WHERE id = $1',
                [c.id, b.success ? 'succeeded' : 'failed', result]);
            // A comment that didn't land is said in the card's thread, not dropped silently
            if (!b.success && c.action === 'issue_comment') notice = await commentFailed(db, c, result.error);
            return { status: 200, body: { ok: true } };
        });
        emit(request, [notice, ...scanNotices]);
        return reply.status(r.status).send(r.body);
    });
}
