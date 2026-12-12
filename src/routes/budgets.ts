import type { FastifyInstance } from 'fastify';
import { asService } from '../lib/agent-sessions';
import { isServerOwner } from '../lib/direct-agents';
import { boxLive } from '../lib/boxes/adapters';
import { budgetOf, budgetsOf, liveBoxesOf, MAX_BUDGET_MICROS, removeBudget, setBudget, type BudgetState } from '../lib/person-budget';
import type { PoolClient } from 'pg';
import { ULID_PATTERN } from './shared';

/**
 * A budget per person (docs/budgets.md). The server's owner sets, changes, resets and removes
 * budgets and sees everyone's; a member sees their own and nothing of anyone else's. People only.
 */

const serverParams = { type: 'object', additionalProperties: false, required: ['serverId'], properties: { serverId: { type: 'string', pattern: ULID_PATTERN } } };
const personParams = { type: 'object', additionalProperties: false, required: ['serverId', 'userId'], properties: { serverId: { type: 'string', pattern: ULID_PATTERN }, userId: { type: 'string', pattern: ULID_PATTERN } } };

const view = (b: BudgetState) => ({
    limitMicros: b.limitMicros, period: b.period, periodStart: b.periodStart, resetsAt: b.resetsAt,
    spentMicros: b.spentMicros, leftMicros: b.leftMicros, unpricedTokens: b.unpricedTokens, exhausted: b.exhausted,
});

/** The caller, if a person and a member of the server; else the 403 was sent. */
async function member(request: any, reply: any): Promise<{ db: PoolClient; serverId: string; userId: string; owner: boolean } | null> {
    const { serverId } = request.params as { serverId: string };
    if (!request.userId || request.isBot) { reply.status(403).send({ error: 'forbidden' }); return null; }
    const db = request.dbClient!;
    const userId = String(request.userId).trim();
    const m = await db.query('SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2', [serverId, userId]);
    if (m.rows.length === 0) { reply.status(403).send({ error: 'forbidden' }); return null; }
    return { db, serverId, userId, owner: await isServerOwner(db, serverId, userId) };
}

export async function budgetRoutes(app: FastifyInstance) {
    // GET /servers/:serverId/budgets → { isOwner, mine, people? }
    // `mine`: the caller's own budget and spend, or null (no limit). `people`: every person in the
    // server with their budget or null, for the server's owner only.
    app.get('/servers/:serverId/budgets', { schema: { params: serverParams } }, async (request, reply) => {
        const who = await member(request, reply);
        if (!who) return reply;
        const { db, serverId, userId, owner } = who;
        // Read as the service: the routes decide who sees what (a member: their own row only)
        return asService(db, async () => {
            const mine = await budgetOf(db, serverId, userId);
            if (!owner) return { isOwner: false, mine: mine ? view(mine) : null };
            const budgets = new Map((await budgetsOf(db, serverId)).map(b => [b.userId, b]));
            const people = (await db.query(
                `SELECT btrim(u.id) AS id, u.username FROM server_members m JOIN users u ON u.id = m.user_id
                 WHERE m.server_id = $1 AND NOT u.bot ORDER BY lower(u.username)`, [serverId])).rows
                .map((r: any) => ({ userId: r.id, username: r.username, budget: budgets.has(r.id) ? view(budgets.get(r.id)!) : null }));
            return { isOwner: true, mine: mine ? view(mine) : null, people };
        });
    });

    // GET /servers/:serverId/budgets/:userId → { budget } (null: no limit). The person themselves, or the server's owner.
    app.get('/servers/:serverId/budgets/:userId', { schema: { params: personParams } }, async (request, reply) => {
        const who = await member(request, reply);
        if (!who) return reply;
        const { userId: target } = request.params as { userId: string };
        if (!who.owner && target !== who.userId) return reply.status(403).send({ error: 'forbidden' });
        const b = await asService(who.db, () => budgetOf(who.db, who.serverId, target));
        return { budget: b ? view(b) : null };
    });

    // PUT /servers/:serverId/budgets/:userId { limitMicros, period?, reset? } → { budget }
    // Sets or changes one person's budget; the server's owner only. `reset: true` counts from now again.
    app.put('/servers/:serverId/budgets/:userId', {
        schema: {
            params: personParams,
            body: {
                type: 'object', additionalProperties: false, required: ['limitMicros'],
                properties: {
                    // Micro-USD: 25 dollars is 25000000
                    limitMicros: { type: 'integer', minimum: 0, maximum: MAX_BUDGET_MICROS },
                    period: { type: 'string', enum: ['none', 'monthly'] },
                    reset: { type: 'boolean' },
                },
            },
        },
    }, async (request, reply) => {
        const who = await member(request, reply);
        if (!who) return reply;
        if (!who.owner) return reply.status(403).send({ error: 'forbidden' });
        const { db, serverId } = who;
        const { userId } = request.params as { userId: string };
        const b = request.body as { limitMicros: number; period?: 'none' | 'monthly'; reset?: boolean };
        const out = await asService(db, async () => {
            const person = (await db.query(
                `SELECT u.username FROM server_members m JOIN users u ON u.id = m.user_id WHERE m.server_id = $1 AND m.user_id = $2 AND NOT u.bot`, [serverId, userId])).rows[0];
            if (!person) return { status: 404, body: { error: 'unknown_member' } };
            const old = await budgetOf(db, serverId, userId);
            // Only modes that count tokens for a budgeted person: a box of theirs in a live mode that reports none blocks a
            // new budget. A budget they already have can still be raised or reset (the box was given to them later: the
            // hub holds that box's messages meanwhile, lib/person-budget.ts liveHold), so the notice's one action works.
            const unmetered = old ? [] : (await liveBoxesOf(db, serverId, userId)).filter(x => !boxLive(x.adapter)?.tokens).map(x => x.name);
            if (unmetered.length) {
                const names = unmetered.map(n => `"${n}"`).join(', ');
                return { status: 409, body: { error: 'budget_needs_token_counts', boxes: unmetered,
                    message: `${person.username} owns ${unmetered.length === 1 ? 'the box' : 'the boxes'} ${names}, in live terminal mode, which does not count tokens, so its use could not be counted against a budget. Switch ${unmetered.length === 1 ? 'it' : 'them'} to per-wake runs first.` } };
            }
            await setBudget(db, serverId, userId, b.limitMicros, b.period ?? old?.period ?? 'none', who.userId, b.reset === true);
            return { status: 200, body: { budget: view((await budgetOf(db, serverId, userId))!) } };
        });
        return reply.status(out.status).send(out.body);
    });

    // DELETE /servers/:serverId/budgets/:userId → 204 (no budget: no limit). The server's owner only.
    app.delete('/servers/:serverId/budgets/:userId', { schema: { params: personParams } }, async (request, reply) => {
        const who = await member(request, reply);
        if (!who) return reply;
        if (!who.owner) return reply.status(403).send({ error: 'forbidden' });
        const { userId } = request.params as { userId: string };
        const removed = await asService(who.db, () => removeBudget(who.db, who.serverId, userId));
        return removed ? reply.status(204).send() : reply.status(404).send({ error: 'no_budget' });
    });
}
