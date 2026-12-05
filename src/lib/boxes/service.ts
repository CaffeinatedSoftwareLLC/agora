import { randomBytes } from 'node:crypto';
import { generateUlid } from '../../utils/ulid';
import { hashPassword } from '../../auth/passwords';
import { usernameTaken } from '../usernames';
import { encryptString } from '../encryption';
import { config } from '../../config';
import { BOX_ADAPTER_REGISTRY, type BoxAdapter } from './adapters';
import { defaultAllowlist } from './contract';
import { wildcardTooWide } from './domains';

/**
 * Box rows from the owner API (docs/agent-boxes.md §8, §9). Everything here runs as the table
 * owner (asService in the routes): the box tables have no app_user grants.
 *
 * Creating a box writes rows only. boxd provisions the container and mints the box's host and
 * bot tokens at its first container creation (src/lib/boxes/tokens.ts, generation 0 → 1), so
 * the host starts with an unusable secret and the bot with no token.
 */

export class BoxError extends Error {
    constructor(public status: number, public code: string, public detail?: string) { super(code); }
}

/** The CLIs a box can run: the box adapter registry (adapters.ts) is the only list. */
export { BOX_ADAPTERS, type BoxAdapter } from './adapters';
/** The variable the box's CLI reads its key from (agora-host src/adapters.ts: codex reads only CODEX_API_KEY). */
export const API_KEY_ENV = Object.fromEntries(
    Object.entries(BOX_ADAPTER_REGISTRY).map(([adapter, spec]) => [adapter, spec.apiKeyEnv])
) as Record<BoxAdapter, string>;
/** A deleted box's home volume is kept this long (§9.6). */
export const DELETE_GRACE_DAYS = 7;
export const REPO_PATTERN = '^[A-Za-z0-9-]{1,39}/[A-Za-z0-9._-]{1,100}$';
/** A model ID as agora-host's claim schema accepts it (agora-host src/types.ts): anything else never wakes. */
export const MODEL_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:/-]*$';
/**
 * A model a box agent may not use: an OpenRouter `:online` variant searches the web on the
 * provider's side, which no edge allowlist sees (docs/agent-boxes.md §8.1).
 */
export const providerWebSearchModel = (model: string) => /:online$/i.test(model.trim());

export function parseRepo(full: string): { owner: string; repo: string } {
    const [owner, repo] = full.split('/');
    if (!new RegExp(REPO_PATTERN).test(full) || repo === '.' || repo === '..') throw new BoxError(400, 'invalid_repo', full);
    return { owner, repo };
}

function uniqueRepos(repos: string[] | undefined): { owner: string; repo: string }[] {
    const seen = new Map<string, { owner: string; repo: string }>();
    for (const r of repos ?? []) {
        const parsed = parseRepo(r);
        seen.set(`${parsed.owner}/${parsed.repo}`.toLowerCase(), parsed);
    }
    // Each repo is cloned to ~/work/<repo>: two owners' repos of the same name would share it
    const names = new Set<string>();
    for (const r of seen.values()) {
        const name = r.repo.toLowerCase();
        if (names.has(name)) throw new BoxError(400, 'repo_name_collision');
        names.add(name);
    }
    return [...seen.values()];
}

async function requireChannel(db: any, serverId: string, channelId: string): Promise<void> {
    const ch = await db.query(`SELECT 1 FROM channels WHERE id = $1 AND server_id = $2`, [channelId, serverId]);
    if (ch.rows.length === 0) throw new BoxError(400, 'unknown_channel');
}

async function grantChannel(db: any, botId: string, channelId: string, userId: string): Promise<void> {
    await db.query(
        `INSERT INTO bot_channel_access (bot_id, channel_id, granted_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [botId, channelId, userId]
    );
}

/**
 * The person a box is given to (docs/agent-boxes.md, "Whose box it is"): a person, not a bot, with
 * an active account, who is a member of the box's server. A box on a subscription login stays with
 * the server owner: that login is the plan owner's own, and its terminal is that account's CLI,
 * so nobody else may be handed it (docs/provider-terms.md).
 */
async function requireBoxOwner(db: any, serverId: string, ownerId: string, auth: string): Promise<void> {
    const row = (await db.query(
        `SELECT u.bot, u.account_status, srv.owner_id,
                EXISTS (SELECT 1 FROM server_members m WHERE m.server_id = srv.id AND m.user_id = u.id) AS member
         FROM users u JOIN servers srv ON srv.id = $1 WHERE u.id = $2`,
        [serverId, ownerId]
    )).rows[0];
    if (!row || row.bot || row.account_status !== 'active' || !row.member) throw new BoxError(400, 'unknown_owner', 'The owner must be a person who is a member of this server');
    if (auth !== 'api_key' && row.owner_id.trim() !== ownerId.trim())
        throw new BoxError(409, 'subscription_box_owner', 'A box on a subscription login belongs to the server owner; give a box on an API key to someone else');
}

export interface CreateBoxInput {
    serverId: string;
    userId: string;
    /** Whose box it is; the creator (the server owner) when left out. */
    ownerId?: string;
    name: string;
    adapter: BoxAdapter;
    auth?: 'subscription' | 'api_key';
    apiKey?: string;
    homeChannelId: string;
    repos?: string[];
    model?: string | null;
    effort?: string | null;
}

/** The box's bot, host, profile, box row and repos, in the caller's transaction. Returns the box ID. */
export async function createBox(db: any, input: CreateBoxInput): Promise<string> {
    const spec = BOX_ADAPTER_REGISTRY[input.adapter];
    if (!spec) throw new BoxError(400, 'unsupported_adapter');
    // The adapter's first sign-in mode is its default: subscription where it has a login to relay
    const auth = input.auth ?? spec.authModes[0];
    if (!(spec.authModes as readonly string[]).includes(auth)) throw new BoxError(400, 'auth_not_supported', `${spec.label} in a box signs in with ${spec.authModes.join(' or ')}`);
    if (spec.modelRequired && !input.model) throw new BoxError(400, 'model_required', `${spec.label} needs a model`);
    if (input.model && providerWebSearchModel(input.model))
        throw new BoxError(400, 'model_not_allowed', 'An :online model searches the web on the provider\'s side, around the box\'s edge; pick the model without :online');
    if (auth === 'api_key' && !input.apiKey) throw new BoxError(400, 'api_key_required');
    if (auth !== 'api_key' && input.apiKey) throw new BoxError(400, 'api_key_needs_api_key_auth');
    await requireChannel(db, input.serverId, input.homeChannelId);
    const ownerId = (input.ownerId ?? input.userId).trim();
    await requireBoxOwner(db, input.serverId, ownerId, auth);
    const repos = uniqueRepos(input.repos);
    // Same checks as Settings → Agents (POST /servers/:id/agents): one name for the bot and its profile
    if (await usernameTaken(db, input.name)) throw new BoxError(409, 'name_taken');
    const profileName = await db.query(`SELECT 1 FROM agent_profiles WHERE server_id = $1 AND name = $2`, [input.serverId, input.name]);
    if (profileName.rows.length) throw new BoxError(409, 'name_taken');

    const boxId = generateUlid(), botId = generateUlid(), hostId = generateUlid(), profileId = generateUlid();
    // Nobody knows this secret: the host is unusable until boxd mints its real one
    const placeholder = await hashPassword(randomBytes(32).toString('hex'));
    const key = input.apiKey ? encryptString(input.apiKey, config.encryptionKey) : null;

    await db.query(
        `INSERT INTO users (id, username, bot, bot_owner_id, server_id) VALUES ($1, $2, true, $3, $4)`,
        [botId, input.name, input.userId, input.serverId]
    );
    await grantChannel(db, botId, input.homeChannelId, input.userId);
    await db.query(
        `INSERT INTO agent_hosts (id, server_id, name, secret_hash, created_by, kind, box_id)
         VALUES ($1, $2, $3, $4, $5, 'box', $6)`,
        [hostId, input.serverId, `box-${input.name}`, placeholder, input.userId, boxId]
    );
    await db.query(
        `INSERT INTO agent_profiles (id, server_id, name, bot_id, host_id, adapter, model, effort, workdir_alias, created_by,
                                     auth_mode, api_key_env, host_mode)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'work', $9, $10, $11, false)`,
        [profileId, input.serverId, input.name, botId, hostId, input.adapter, input.model ?? null, input.effort ?? null, input.userId,
         auth, auth === 'api_key' ? API_KEY_ENV[input.adapter] : null]
    );
    await db.query(
        `INSERT INTO agent_boxes (id, server_id, profile_id, host_id, home_channel_id, allowed_domains,
                                  api_key_env, api_key_enc, api_key_iv, api_key_tag, created_by, owner_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [boxId, input.serverId, profileId, hostId, input.homeChannelId, defaultAllowlist(input.adapter),
         key ? API_KEY_ENV[input.adapter] : null, key?.encrypted ?? null, key?.iv ?? null, key?.authTag ?? null, input.userId, ownerId]
    );
    for (const r of repos) {
        await db.query(`INSERT INTO box_repos (box_id, owner, repo) VALUES ($1, $2, $3)`, [boxId, r.owner, r.repo]);
    }
    return boxId;
}

export interface PatchBoxInput {
    allowedDomains?: string[];
    repos?: string[];
    cpus?: number;
    memoryMb?: number;
    pids?: number;
    homeChannelId?: string;
    terminalIdleMinutes?: number;
    terminalMaxHours?: number;
    terminalRateKbps?: number;
}

/**
 * Give a box to another person (docs/agent-boxes.md, "Whose box it is"). Returns false when that
 * person already is its owner (nothing changes), true when the box changed hands.
 *
 * A box that changes hands is wiped, always: its home folder holds the previous owner's work,
 * shell history and logins, and its terminals their scrollback. So this is a Reset in the same
 * transaction (a new empty home volume and new tokens on boxd's next pass), with the same typed
 * confirmation, and `owner_wipe_owed_at` keeps every terminal of the box closed until boxd has
 * done it (owner.ts). What the previous owner allowed goes too: approvals not used yet and the
 * per-channel auto-allow. The caller sets gatewayAccessChanged, so open terminals end at once.
 */
export async function changeBoxOwner(
    db: any,
    box: { id: string; name: string; server_id: string; auth_mode: string; desired_state: string; current_owner_id: string | null },
    ownerId: string, confirm: string | undefined,
): Promise<boolean> {
    if (box.desired_state === 'deleted') throw new BoxError(409, 'box_deleted');
    await requireBoxOwner(db, box.server_id, ownerId, box.auth_mode);
    if (box.current_owner_id !== null && box.current_owner_id === ownerId.trim()) return false;
    if (confirm !== box.name) throw new BoxError(400, 'confirm_required', 'Giving a box to someone else wipes its home folder and logins. Type the box name to do it');
    await db.query(
        `UPDATE agent_boxes SET owner_id = $2, owner_wipe_owed_at = NOW(), pending_action = 'reset', action_requested_at = NOW(),
                login_state = 'none', updated_at = NOW()
         WHERE id = $1`,
        [box.id, ownerId]
    );
    await db.query(
        `UPDATE box_login_requests SET status = 'cancelled', verification_url = NULL, user_code = NULL,
                pasted_code_enc = NULL, pasted_code_iv = NULL, pasted_code_tag = NULL, updated_at = NOW()
         WHERE box_id = $1 AND status IN ('requested', 'claimed', 'awaiting_user', 'awaiting_code', 'code_sent')`,
        [box.id]
    );
    await db.query(`UPDATE box_edge_requests SET status = 'expired', updated_at = NOW() WHERE box_id = $1 AND status = 'allowed' AND kind IN ('push', 'pr')`, [box.id]);
    await db.query(`DELETE FROM box_push_policies WHERE box_id = $1`, [box.id]);
    // The old container must not act again: until boxd's reset it still holds the previous owner's
    // home folder, and a wake or a file upload through its tokens would carry that out. The same
    // two revocations as a delete; boxd's reset mints new tokens and un-revokes the host
    // (rotateBoxTokens). The request's gateway re-check cuts the bot's open socket at once.
    await db.query(
        `UPDATE agent_hosts SET revoked_at = NOW() WHERE id = (SELECT host_id FROM agent_boxes WHERE id = $1) AND revoked_at IS NULL`, [box.id]);
    await db.query(
        `UPDATE bot_tokens SET revoked_at = NOW() WHERE bot_id = (SELECT p.bot_id FROM agent_boxes b JOIN agent_profiles p ON p.id = b.profile_id WHERE b.id = $1) AND revoked_at IS NULL`, [box.id]);
    return true;
}

export async function patchBox(db: any, box: { id: string; server_id: string; bot_id: string }, patch: PatchBoxInput, userId: string): Promise<void> {
    if (patch.homeChannelId) {
        await requireChannel(db, box.server_id, patch.homeChannelId);
        await grantChannel(db, box.bot_id, patch.homeChannelId, userId);
    }
    const domains = patch.allowedDomains ? [...new Set(patch.allowedDomains.map(d => d.toLowerCase()))] : null;
    // A wildcard over a public suffix (`*.co.uk`, `*.github.io`) would reach everyone's sites
    const wide = domains?.find(wildcardTooWide);
    if (wide) throw new BoxError(400, 'invalid_domain', `${wide} covers a public suffix; use *.<your domain>`);
    await db.query(
        `UPDATE agent_boxes SET
            allowed_domains = COALESCE($2, allowed_domains),
            cpus = COALESCE($3, cpus), memory_mb = COALESCE($4, memory_mb), pids = COALESCE($5, pids),
            home_channel_id = COALESCE($6, home_channel_id),
            terminal_idle_minutes = COALESCE($7, terminal_idle_minutes), terminal_max_hours = COALESCE($8, terminal_max_hours),
            terminal_rate_kbps = COALESCE($9, terminal_rate_kbps), updated_at = NOW()
         WHERE id = $1`,
        [box.id, domains, patch.cpus ?? null, patch.memoryMb ?? null, patch.pids ?? null, patch.homeChannelId ?? null,
         patch.terminalIdleMinutes ?? null, patch.terminalMaxHours ?? null, patch.terminalRateKbps ?? null]
    );
    if (patch.repos) {
        // Keep rows that stay (their default branch is cached)
        const repos = uniqueRepos(patch.repos);
        const keep = repos.map(r => `${r.owner}/${r.repo}`.toLowerCase());
        const before = (await db.query(`SELECT lower(owner || '/' || repo) AS name FROM box_repos WHERE box_id = $1`, [box.id])).rows.map((r: any) => r.name).sort();
        const changed = before.join(' ') !== [...keep].sort().join(' ');
        await db.query(`DELETE FROM box_repos WHERE box_id = $1 AND NOT (lower(owner || '/' || repo) = ANY($2))`, [box.id, keep]);
        for (const r of repos) {
            await db.query(
                `INSERT INTO box_repos (box_id, owner, repo) SELECT $1, $2::varchar, $3::varchar
                 WHERE NOT EXISTS (SELECT 1 FROM box_repos WHERE box_id = $1 AND lower(owner) = lower($2::varchar) AND lower(repo) = lower($3::varchar))`,
                [box.id, r.owner, r.repo]
            );
        }
        // The repo list and the workdir are part of the box's config, read when its container
        // is created: a change takes a rebuild (home kept; the box clones what's new at start).
        // A reset already asked for is stronger and stays.
        if (changed) {
            await db.query(
                `UPDATE agent_boxes SET pending_action = 'rebuild', action_requested_at = NOW(), updated_at = NOW()
                 WHERE id = $1 AND desired_state <> 'deleted' AND pending_action IS DISTINCT FROM 'reset'`,
                [box.id]
            );
        }
    }
}

/**
 * Delete (§9.6): the box's host and every token of its bot stop working in this transaction;
 * boxd removes the container and network, and the home volume after the grace period.
 */
export async function deleteBox(db: any, box: { id: string; host_id: string; bot_id: string }): Promise<void> {
    await db.query(
        `UPDATE agent_boxes SET desired_state = 'deleted', deleted_at = NOW(), pending_action = NULL, action_requested_at = NULL,
                volume_purge_after = NOW() + make_interval(days => $2), login_state = 'none', updated_at = NOW()
         WHERE id = $1`,
        [box.id, DELETE_GRACE_DAYS]
    );
    await db.query(`UPDATE agent_hosts SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL`, [box.host_id]);
    // Every token of the box's bot, not only the box-bound ones: a box bot holds no other
    await db.query(`UPDATE bot_tokens SET revoked_at = NOW() WHERE bot_id = $1 AND revoked_at IS NULL`, [box.bot_id]);
    await db.query(
        `UPDATE box_login_requests SET status = 'cancelled', verification_url = NULL, user_code = NULL,
                pasted_code_enc = NULL, pasted_code_iv = NULL, pasted_code_tag = NULL, updated_at = NOW()
         WHERE box_id = $1 AND status IN ('requested', 'claimed', 'awaiting_user', 'awaiting_code', 'code_sent')`,
        [box.id]
    );
    // Approvals made for this box don't outlive it
    await db.query(
        `UPDATE box_edge_requests SET status = 'expired', updated_at = NOW() WHERE box_id = $1 AND status IN ('pending', 'allowed')`,
        [box.id]
    );
}

/** Restore within the grace period: boxd rebuilds it at a new generation with fresh tokens. */
export async function restoreBox(db: any, boxId: string): Promise<void> {
    const r = await db.query(
        // A box deleted before the wipe a change of owner owed is still owed it
        `UPDATE agent_boxes SET desired_state = 'running', deleted_at = NULL, volume_purge_after = NULL,
                pending_action = CASE WHEN owner_wipe_owed_at IS NOT NULL THEN 'reset' ELSE 'rebuild' END,
                action_requested_at = NOW(), owner_wipe_owed_at = CASE WHEN owner_wipe_owed_at IS NOT NULL THEN NOW() END, updated_at = NOW()
         WHERE id = $1 AND desired_state = 'deleted' AND volume_purge_after > NOW() RETURNING id`,
        [boxId]
    );
    if (r.rows.length === 0) throw new BoxError(409, 'not_restorable');
}

/** Delete now: boxd removes the home volume on its next pass (the row stays as the record). */
export async function purgeBox(db: any, boxId: string): Promise<void> {
    const r = await db.query(
        `UPDATE agent_boxes SET volume_purge_after = NOW(), updated_at = NOW() WHERE id = $1 AND desired_state = 'deleted' RETURNING id`,
        [boxId]
    );
    if (r.rows.length === 0) throw new BoxError(409, 'not_deleted');
}

export type BoxAction = 'start' | 'stop' | 'restart' | 'rebuild' | 'reset';

/**
 * Owner actions. start/stop set desired_state; restart, rebuild and reset are pending_action for
 * boxd, always with action_requested_at (boxd clears the action only if both still match).
 * A failed box is left alone by boxd until an action is set, so start on it also restarts it.
 */
export async function boxAction(db: any, box: { id: string; name: string; state: string; desired_state: string }, action: BoxAction, confirm?: string): Promise<void> {
    if (box.desired_state === 'deleted') throw new BoxError(409, 'box_deleted');
    if (action === 'reset' && confirm !== box.name) throw new BoxError(400, 'confirm_required', 'Type the box name to reset it');
    if (action === 'start') {
        await db.query(
            `UPDATE agent_boxes SET desired_state = 'running',
                    pending_action = CASE WHEN state = 'failed' AND pending_action IS NULL THEN 'restart' ELSE pending_action END,
                    action_requested_at = CASE WHEN state = 'failed' AND pending_action IS NULL THEN NOW() ELSE action_requested_at END,
                    updated_at = NOW()
             WHERE id = $1`,
            [box.id]
        );
        return;
    }
    if (action === 'stop') {
        await db.query(`UPDATE agent_boxes SET desired_state = 'stopped', updated_at = NOW() WHERE id = $1`, [box.id]);
        return;
    }
    // A stronger action replaces a weaker pending one (reset > rebuild > restart), never the reverse
    await db.query(
        `UPDATE agent_boxes SET pending_action = $2, action_requested_at = NOW(), updated_at = NOW(),
                login_state = CASE WHEN $2 = 'reset' THEN 'none' ELSE login_state END
         WHERE id = $1 AND (pending_action IS NULL
               OR array_position(ARRAY['restart', 'rebuild', 'reset'], pending_action::text) <= array_position(ARRAY['restart', 'rebuild', 'reset'], $2::text))`,
        [box.id, action]
    );
}
