import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { setupTestApp, authedUser, createServer, joinViaInvite, cleanDatabase } from '../helpers';
import { generateUlid } from '../../src/utils/ulid';
import { Permissions } from '../../src/permissions';

/**
 * Checking a reported commit on an agent host (U5, docs/receipts.md, src/lib/commit-check.ts):
 * who may ask, which sha, which host, what an older host sees, how the answer lands on the claim,
 * and that it never holds a run back or changes the grade.
 *
 * Cast: owner; director (DirectAgents); member (no authority); codex (an agent with a profile on
 * the owner's host, posting with its personal token, so its claims are `no_run`).
 */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
type User = Awaited<ReturnType<typeof authedUser>>;
let owner: User, director: User, member: User;
let serverId: string, channelId: string, hostId: string;
let hostAuth: { Authorization: string };
let codex: { botId: string; auth: { Authorization: string }; profileId: string };

const SHA = 'abc1234';
const FULL = 'abc1234' + 'f'.repeat(33);
const header = (mode: string, state: string) => `[AGORA/v1 MODE=${mode} STATE=${state}]`;

async function post(auth: object, content: string, threadId?: string): Promise<any> {
    const res = await ctx.request.post(threadId ? `/channels/${channelId}/messages/${threadId}/replies` : `/channels/${channelId}/messages`).set(auth).send({ content });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return res.body;
}

/** A thread with a codex DONE (no run) that reports `SHA`. */
async function claim(): Promise<{ threadId: string; receiptId: string }> {
    const start = await post(codex.auth, `${header('fix', 'START')}\nFix the upload race.\nparticipants: [codex]`);
    await post(codex.auth, `${header('fix', 'DONE')}\nFixed, see ${SHA}.`, start.id);
    const list = await ctx.request.get(`/channels/${channelId}/threads/${start.id}/receipts`).set(owner.auth);
    const receiptId = list.body.receipts.find((r: any) => r.kind === 'claim').id;
    expect((await ctx.request.post(`/channels/${channelId}/receipts/${receiptId}/attach`).set(codex.auth).send({ sha: SHA })).status).toBe(200);
    return { threadId: start.id, receiptId };
}

async function startSession(): Promise<string> {
    const id = generateUlid();
    await ctx.db.query(`INSERT INTO agent_sessions (id, server_id, channel_id, bot_id, profile_id, started_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [id, serverId, channelId, codex.botId, codex.profileId, owner.userId]);
    return id;
}

const check = (auth: object, receiptId: string, body: object) => ctx.request.post(`/channels/${channelId}/receipts/${receiptId}/commit-check`).set(auth).send(body);
const next = (caps = true) => ctx.request.get(`/agent-hosts/@me/workspace-commands/next${caps ? '?caps=commit_check' : ''}`).set(hostAuth);
const result = (cmd: any, success: boolean, body: object) =>
    ctx.request.post(`/agent-hosts/@me/workspace-commands/${cmd.id}/result`).set(hostAuth).send({ claimToken: cmd.claimToken, success, result: body });
const receiptOf = async (receiptId: string) => (await ctx.db.query(`SELECT grade, grade_reason, evidence, history FROM thread_receipts WHERE id = $1`, [receiptId])).rows[0];

beforeAll(async () => {
    ctx = await setupTestApp();
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'ccowner');
    const server = await createServer(ctx.request, owner.auth, 'Commit Check');
    serverId = server.serverId;
    channelId = server.generalChannelId;
    director = await authedUser(ctx.request, 'ccdirector');
    member = await authedUser(ctx.request, 'ccmember');
    await joinViaInvite(ctx.request, owner.auth, director.auth, serverId);
    await joinViaInvite(ctx.request, owner.auth, member.auth, serverId);
    const role = await ctx.request.post(`/servers/${serverId}/roles`).set(owner.auth).send({ name: 'Orchestrator', permissions: Permissions.DirectAgents.toString() });
    await ctx.request.put(`/servers/${serverId}/members/${director.userId}/roles/${role.body.id}`).set(owner.auth);
    await ctx.db.query('UPDATE channels SET bot_rate_limit = 1000, max_bot_hops = 1000, max_thread_bot_hops = 0 WHERE id = $1', [channelId]);

    const host = await ctx.request.post(`/servers/${serverId}/agent-hosts`).set(owner.auth).send({ name: 'pc' });
    hostId = host.body.host.id;
    hostAuth = { Authorization: `AgentHost ${host.body.token}` };
    const bot = await ctx.request.post(`/servers/${serverId}/bots`).set(owner.auth).send({ username: 'codex' });
    const token = await ctx.request.post(`/servers/${serverId}/bots/${bot.body.id}/tokens`).set(owner.auth).send({});
    await ctx.request.post(`/channels/${channelId}/bots/${bot.body.id}`).set(owner.auth);
    const profile = await ctx.request.post(`/servers/${serverId}/agent-profiles`).set(owner.auth)
        .send({ hostModeAck: true, name: 'codex', botId: bot.body.id, hostId, adapter: 'codex', workdirAlias: 'agora', model: 'm', effort: 'high' });
    expect(profile.status, JSON.stringify(profile.body)).toBe(201);
    codex = { botId: bot.body.id, auth: { Authorization: `Bot ${token.body.token}` }, profileId: profile.body.id };
});

afterAll(async () => { await ctx.close(); });

beforeEach(async () => {
    await ctx.db.query('TRUNCATE thread_receipts, receipt_votes, agent_workspace_commands, agent_runs, agent_inbox, agent_batches, agent_session_threads, agent_sessions CASCADE');
    await ctx.db.query('UPDATE agent_hosts SET commit_check_seen_at = NULL');
});

describe('who may ask, and for which sha', () => {
    it('only the owner or a director, never an agent or a plain member; only a sha the author reported; only a claim', async () => {
        await startSession();
        await next();
        const { receiptId } = await claim();
        expect((await check(member.auth, receiptId, { sha: SHA })).status).toBe(403);
        expect((await check(codex.auth, receiptId, { sha: SHA })).status).toBe(403);
        expect((await check(owner.auth, receiptId, { sha: 'deadbee' })).body).toEqual({ error: 'sha_not_reported' });
        expect((await check(owner.auth, receiptId, { sha: 'NOT-A-SHA' })).status).toBe(400);
        expect((await check(owner.auth, generateUlid(), { sha: SHA })).status).toBe(404);
        expect((await check(director.auth, receiptId, { sha: SHA })).status).toBe(202);
    });
});

describe('which host', () => {
    it('409 no_host when no host advertised commit_check lately; an older host never gets one', async () => {
        await startSession();
        const { receiptId } = await claim();
        // The host polls without the capability (an older agora-host)
        expect((await next(false)).status).toBe(204);
        expect((await check(owner.auth, receiptId, { sha: SHA })).body).toEqual({ error: 'no_host' });
        // It said so, but too long ago
        await next();
        await ctx.db.query(`UPDATE agent_hosts SET commit_check_seen_at = NOW() - INTERVAL '10 minutes'`);
        expect((await check(owner.auth, receiptId, { sha: SHA })).body).toEqual({ error: 'no_host' });

        await next();
        expect((await check(owner.auth, receiptId, { sha: SHA })).status).toBe(202);
        // Queued, but an older host polling without the capability is not handed it
        expect((await next(false)).status).toBe(204);
        const claimed = await next();
        expect(claimed.status).toBe(200);
        expect(claimed.body).toMatchObject({ action: 'commit_check', payload: { sha: SHA, receiptId }, workdirAlias: 'agora', profile: 'codex' });
    });

    it('a claim without a session goes to a session on a host that can check; a named session must be in the channel and ready', async () => {
        const sessionId = await startSession();
        await next();
        const { receiptId } = await claim();
        expect((await check(owner.auth, receiptId, { sha: SHA, sessionId: generateUlid() })).body).toEqual({ error: 'no_host' });
        const queued = await check(owner.auth, receiptId, { sha: SHA, sessionId });
        expect(queued.status).toBe(202);
        const row = (await ctx.db.query(`SELECT btrim(session_id) AS s, action FROM agent_workspace_commands WHERE id = $1`, [queued.body.commandId])).rows[0];
        expect(row).toEqual({ s: sessionId, action: 'commit_check' });
        // A second check on the same session waits for the first
        expect((await check(owner.auth, receiptId, { sha: SHA })).body).toEqual({ error: 'session_busy' });
    });
});

describe('the answer', () => {
    it('lands on the claim keyed by the reported sha, posts no notice, and never changes the grade', async () => {
        await startSession();
        await next();
        const { receiptId } = await claim();
        const queued = await check(owner.auth, receiptId, { sha: SHA });
        expect(queued.body.receipt.evidence.hostChecks[SHA]).toMatchObject({ status: 'queued', profile: 'codex', workdirAlias: 'agora', requestedBy: owner.userId });
        const notices = async () => Number((await ctx.db.query(`SELECT COUNT(*) FROM messages WHERE channel_id = $1 AND content LIKE 'Workspace %'`, [channelId])).rows[0].count);
        const before = await notices();

        const cmd = (await next()).body;
        expect((await result(cmd, true, { found: true })).body).toEqual({ error: 'invalid_commit_check_result' });
        expect((await result(cmd, true, { found: true, commit: FULL, branches: ['main', 'agora/codex/x'], message: 'Commit found' })).status).toBe(200);

        const r = await receiptOf(receiptId);
        expect(r.evidence.hostChecks[SHA]).toMatchObject({ status: 'found', commit: FULL, branches: ['main', 'agora/codex/x'], profile: 'codex', workdirAlias: 'agora', error: null });
        expect(r).toMatchObject({ grade: 'unverified', grade_reason: 'no_run' });
        expect(r.history.map((h: any) => [h.type, h.status])).toEqual([['host_check', 'queued'], ['host_check', 'found']]);
        expect(await notices()).toBe(before);

        // The session sheet's "latest command" never picks up a receipt's check
        const latest = await ctx.request.get(`/channels/${channelId}/sessions/${cmd.sessionId}/workspace-commands/latest`).set(owner.auth);
        expect(latest.body.command).toBeNull();
    });

    it('not found and failures are recorded as such', async () => {
        await startSession();
        await next();
        const { receiptId } = await claim();
        await check(owner.auth, receiptId, { sha: SHA });
        await result((await next()).body, true, { found: false, message: 'Commit not found in this repository' });
        expect((await receiptOf(receiptId)).evidence.hostChecks[SHA]).toMatchObject({ status: 'not_found', commit: null, branches: [] });

        await check(owner.auth, receiptId, { sha: SHA });
        await result((await next()).body, false, { error: 'not_a_repository' });
        expect((await receiptOf(receiptId)).evidence.hostChecks[SHA]).toMatchObject({ status: 'failed', error: 'not_a_repository' });
    });

    it('a check nobody claims is given up and frees the session; an expired lease says the host timed out', async () => {
        const sessionId = await startSession();
        await next();
        const { receiptId } = await claim();
        await check(owner.auth, receiptId, { sha: SHA });
        await ctx.db.query(`UPDATE agent_workspace_commands SET created_at = NOW() - INTERVAL '10 minutes'`);
        // The owner opens the session's diff: the stale check no longer holds the slot
        const diff = await ctx.request.post(`/channels/${channelId}/sessions/${sessionId}/workspace-commands`).set(owner.auth).send({ action: 'diff' });
        expect(diff.status, JSON.stringify(diff.body)).toBe(202);
        expect((await receiptOf(receiptId)).evidence.hostChecks[SHA]).toMatchObject({ status: 'failed', error: 'host_did_not_claim' });
        await ctx.db.query(`TRUNCATE agent_workspace_commands`);

        await check(owner.auth, receiptId, { sha: SHA });
        expect((await next()).status).toBe(200);
        await ctx.db.query(`UPDATE agent_workspace_commands SET lease_until = NOW() - INTERVAL '1 second'`);
        await next();
        expect((await receiptOf(receiptId)).evidence.hostChecks[SHA]).toMatchObject({ status: 'failed', error: 'host_timeout' });
        const warned = await ctx.db.query(`SELECT 1 FROM messages WHERE channel_id = $1 AND content LIKE 'Workspace command timed out%'`, [channelId]);
        expect(warned.rows).toHaveLength(0);
    });
});

describe('it never holds a run back, and a run never holds it back', () => {
    it('a queued check does not stop the session from claiming a run, and a running session still gets its check', async () => {
        await startSession();
        await next();
        const { receiptId } = await claim();
        await check(owner.auth, receiptId, { sha: SHA });
        // The owner wakes codex: the run is claimed although a commit check is queued for its session
        await post(owner.auth, '@codex please look at the upload race');
        const run = await ctx.request.get('/agent-hosts/@me/runs/next?wait=0').set(hostAuth);
        expect(run.status, JSON.stringify(run.body)).toBe(200);
        // With that run going, the host is still handed the check
        const cmd = await next();
        expect(cmd.status).toBe(200);
        expect(cmd.body.action).toBe('commit_check');
    });
});

describe('review fixes (S2)', () => {
    it('reading the receipts gives up a stuck check, queued or with a lapsed lease, with no host poll', async () => {
        await startSession();
        await next();
        const { threadId, receiptId } = await claim();
        await check(owner.auth, receiptId, { sha: SHA });
        await ctx.db.query(`UPDATE agent_workspace_commands SET created_at = NOW() - INTERVAL '10 minutes'`);
        const read = await ctx.request.get(`/channels/${channelId}/threads/${threadId}/receipts`).set(member.auth);
        expect(read.status).toBe(200);
        expect(read.body.receipts.find((r: any) => r.id === receiptId).evidence.hostChecks[SHA]).toMatchObject({ status: 'failed', error: 'host_did_not_claim' });

        await check(owner.auth, receiptId, { sha: SHA });
        expect((await next()).status).toBe(200);
        await ctx.db.query(`UPDATE agent_workspace_commands SET lease_until = NOW() - INTERVAL '1 second' WHERE status = 'claimed'`);
        const rollup = await ctx.request.get(`/channels/${channelId}/receipts`).set(member.auth);
        expect(rollup.body.receipts.find((r: any) => r.id === receiptId).evidence.hostChecks[SHA]).toMatchObject({ status: 'failed', error: 'host_timeout' });
        // The session's slot is free again
        expect((await check(owner.auth, receiptId, { sha: SHA })).status).toBe(202);
    });

    it('prefers a live session scoped to the claim\'s thread over a newer channel session', async () => {
        const { threadId, receiptId } = await claim();
        const scoped = generateUlid();
        await ctx.db.query(`INSERT INTO agent_sessions (id, server_id, channel_id, bot_id, profile_id, started_by, thread_id) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [scoped, serverId, channelId, codex.botId, codex.profileId, owner.userId, threadId]);
        await ctx.db.query(`UPDATE agent_sessions SET state = 'ended', ended_at = NOW() WHERE id <> $1`, [scoped]);
        const newer = await startSession();
        expect(newer > scoped).toBe(true);
        await next();
        const queued = await check(owner.auth, receiptId, { sha: SHA });
        expect(queued.status, JSON.stringify(queued.body)).toBe(202);
        const row = (await ctx.db.query(`SELECT btrim(session_id) AS s FROM agent_workspace_commands WHERE id = $1`, [queued.body.commandId])).rows[0];
        expect(row.s).toBe(scoped);
    });
});

