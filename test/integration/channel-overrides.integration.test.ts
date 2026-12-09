import { io, Socket } from 'socket.io-client';
import { setupTestApp, authedUser, createServer, joinViaInvite, cleanDatabase } from '../helpers';
import { Permissions } from '../../src/permissions';
import { generateUlid } from '../../src/utils/ulid';

/**
 * Channel overrides apply to the channel-scoped decisions in threads and messages: who may
 * summon bots with an @mention, who may close or reopen a thread, and who sees canClose in
 * the thread list. Also: a bot taken out of a channel cannot poll its permission relay there,
 * and an uploader who lost the channel cannot delete the file.
 */

type User = Awaited<ReturnType<typeof authedUser>>;
let ctx: Awaited<ReturnType<typeof setupTestApp>>;
let owner: User;
let server: Awaited<ReturnType<typeof createServer>>;
const sockets: Socket[] = [];

async function botSocket(token: string): Promise<Socket> {
    const socket = io('http://localhost:4999', { transports: ['websocket'], reconnection: false, autoConnect: false, auth: { token, type: 'bot' } });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('no BotReady')), 2500);
        socket.once('BotReady', () => { clearTimeout(timer); resolve(); });
        socket.connect();
    });
    return socket;
}
async function makeBot(username: string, channelIds: string[]) {
    const created = await ctx.request.post(`/servers/${server.serverId}/bots`).set(owner.auth).send({ username });
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    const token = await ctx.request.post(`/servers/${server.serverId}/bots/${id}/tokens`).set(owner.auth).send({});
    expect(token.status).toBe(201);
    for (const ch of channelIds) expect((await ctx.request.post(`/channels/${ch}/bots/${id}`).set(owner.auth)).status).toBe(201);
    return { id, username, token: token.body.token as string, auth: { Authorization: `Bot ${token.body.token}` } };
}
async function role(name: string, perms: bigint, ...users: User[]) {
    const res = await ctx.request.post(`/servers/${server.serverId}/roles`).set(owner.auth).send({ name, permissions: perms.toString() });
    expect(res.status).toBe(201);
    for (const u of users) expect((await ctx.request.put(`/servers/${server.serverId}/members/${u.userId}/roles/${res.body.id}`).set(owner.auth)).status).toBe(200);
    return res.body.id as string;
}
const memberOverride = (channelId: string, userId: string, allow: bigint, deny: bigint) =>
    ctx.db.query('INSERT INTO channel_member_overrides (channel_id, user_id, allow, deny) VALUES ($1,$2,$3,$4) ON CONFLICT (channel_id, user_id) DO UPDATE SET allow = EXCLUDED.allow, deny = EXCLUDED.deny',
        [channelId, userId, allow.toString(), deny.toString()]);
const everyoneOverride = (channelId: string, allow: bigint, deny: bigint) =>
    ctx.db.query('INSERT INTO channel_role_overrides (channel_id, role_id, allow, deny) VALUES ($1,$2,$3,$4) ON CONFLICT (channel_id, role_id) DO UPDATE SET allow = EXCLUDED.allow, deny = EXCLUDED.deny',
        [channelId, server.everyoneRoleId, allow.toString(), deny.toString()]);
async function newChannel(): Promise<string> {
    const ch = await ctx.request.post(`/servers/${server.serverId}/channels`).set(owner.auth).send({ name: `ov-${generateUlid().toLowerCase()}`, channelType: 3 });
    expect(ch.status).toBe(201);
    return ch.body.id;
}

beforeAll(async () => {
    ctx = await setupTestApp();
    await ctx.app.listen({ port: 4999, host: '127.0.0.1' });
});
afterEach(() => { for (const s of sockets.splice(0)) s.disconnect(); });
afterAll(async () => { await ctx.close(); });
beforeEach(async () => {
    await cleanDatabase(ctx.db);
    owner = await authedUser(ctx.request, 'ovowner');
    server = await createServer(ctx.request, owner.auth, 'Overrides');
});

describe('bot mentions honour the UseBots channel override', () => {
    test.each(['message', 'reply'])('%s: denied by override, allowed by override, owner unaffected', async kind => {
        const ch = await newChannel();
        const helper = await authedUser(ctx.request, 'ovhelper');   // server role grants UseBots
        const denied = await authedUser(ctx.request, 'ovdenied');   // server role grants UseBots, channel denies
        const granted = await authedUser(ctx.request, 'ovgranted'); // no server UseBots, channel allows
        const plain = await authedUser(ctx.request, 'ovplain');     // neither
        for (const u of [helper, denied, granted, plain]) await joinViaInvite(ctx.request, owner.auth, u.auth, server.serverId);
        await role('Bot users', Permissions.UseBots, helper, denied);
        await memberOverride(ch, denied.userId, 0n, Permissions.UseBots);
        await memberOverride(ch, granted.userId, Permissions.UseBots, 0n);
        await memberOverride(ch, owner.userId, 0n, Permissions.UseBots); // the owner holds every bit whatever an override says
        const bot = await makeBot('ovbot', [ch]);
        const socket = await botSocket(bot.token);
        const root = await ctx.request.post(`/channels/${ch}/messages`).set(owner.auth).send({ content: 'thread root' });
        expect(root.status).toBe(201);

        const post = async (u: User) => {
            const res = kind === 'message'
                ? await ctx.request.post(`/channels/${ch}/messages`).set(u.auth).send({ content: `@${bot.username} hi` })
                : await ctx.request.post(`/channels/${ch}/messages/${root.body.id}/replies`).set(u.auth).send({ content: `@${bot.username} hi` });
            expect(res.status, JSON.stringify(res.body)).toBe(201);
            return res.body.id as string;
        };
        // The event is emitted right after the commit, so listen before posting
        const watch = async (u: User) => {
            let id = '';
            const seen = new Promise<boolean>(resolve => {
                const timer = setTimeout(() => { socket.off('MessageMention', on); resolve(false); }, 1200);
                const on = (e: any) => { if (!id || e.messageId !== id) return; clearTimeout(timer); socket.off('MessageMention', on); resolve(true); };
                socket.on('MessageMention', on);
            });
            id = await post(u);
            return seen;
        };
        expect(await watch(helper)).toBe(true);    // control: the server grant works where no override says otherwise
        expect(await watch(denied)).toBe(false);   // the override takes it away
        expect(await watch(granted)).toBe(true);   // the override gives it
        expect(await watch(plain)).toBe(false);
        expect(await watch(owner)).toBe(true);
    });

    test('a bot author never summons bots (unchanged)', async () => {
        const ch = await newChannel();
        const a = await makeBot('ovbota', [ch]);
        const b = await makeBot('ovbotb', [ch]);
        const socket = await botSocket(b.token);
        let id = '';
        const seen = new Promise<boolean>(resolve => {
            const timer = setTimeout(() => resolve(false), 1200);
            socket.on('MessageMention', (e: any) => { if (e.messageId === id) { clearTimeout(timer); resolve(true); } });
        });
        const res = await ctx.request.post(`/channels/${ch}/messages`).set(a.auth).send({ content: `@${b.username} hi` });
        expect(res.status).toBe(201);
        id = res.body.id;
        expect(await seen).toBe(false);
    });
});

describe('thread close and reopen honour the ManageMessages channel override', () => {
    async function world() {
        const ch = await newChannel();
        const mod = await authedUser(ctx.request, 'ovmod');         // server role grants ManageMessages, channel denies
        const granted = await authedUser(ctx.request, 'ovgrant');   // no server grant, channel allows
        const plain = await authedUser(ctx.request, 'ovpl');
        for (const u of [mod, granted, plain]) await joinViaInvite(ctx.request, owner.auth, u.auth, server.serverId);
        await role('Mods', Permissions.ManageMessages, mod);
        await memberOverride(ch, mod.userId, 0n, Permissions.ManageMessages);
        await memberOverride(ch, granted.userId, Permissions.ManageMessages, 0n);
        await memberOverride(ch, owner.userId, 0n, Permissions.ManageMessages);
        const starter = await authedUser(ctx.request, 'ovstarter');
        await joinViaInvite(ctx.request, owner.auth, starter.auth, server.serverId);
        const root = await ctx.request.post(`/channels/${ch}/messages`).set(starter.auth).send({ content: 'work' });
        expect(root.status).toBe(201);
        // A thread shows in the list once it has a reply
        expect((await ctx.request.post(`/channels/${ch}/messages/${root.body.id}/replies`).set(starter.auth).send({ content: 'started' })).status).toBe(201);
        return { ch, mod, granted, plain, starter, threadId: root.body.id as string };
    }
    const patch = (ch: string, id: string, auth: any, closed: boolean) =>
        ctx.request.patch(`/channels/${ch}/messages/${id}/thread`).set(auth).send({ closed });

    test('close and reopen: denied by override, allowed by override, owner unaffected', async () => {
        const w = await world();
        const denied = await patch(w.ch, w.threadId, w.mod.auth, true);
        expect(denied.status).toBe(403);
        expect(denied.body.error).toBe('Not authorized to close this thread');
        expect((await patch(w.ch, w.threadId, w.plain.auth, true)).status).toBe(403);
        expect((await patch(w.ch, w.threadId, w.granted.auth, true)).status).toBe(200);
        // Reopen needs the same bit
        expect((await patch(w.ch, w.threadId, w.mod.auth, false)).status).toBe(403);
        expect((await patch(w.ch, w.threadId, owner.auth, false)).status).toBe(200);
        expect((await patch(w.ch, w.threadId, owner.auth, true)).status).toBe(200);
        // The author is unaffected by overrides on others
        expect((await patch(w.ch, w.threadId, w.starter.auth, false)).status).toBe(200);
    });

    test('the thread list tells each caller the truth about canClose', async () => {
        const w = await world();
        const canClose = async (auth: any) => (await ctx.request.get(`/channels/${w.ch}/threads`).set(auth)).body.find((t: any) => t.id === w.threadId).canClose;
        expect(await canClose(w.mod.auth)).toBe(false);
        expect(await canClose(w.granted.auth)).toBe(true);
        expect(await canClose(w.plain.auth)).toBe(false);
        expect(await canClose(w.starter.auth)).toBe(true);
        expect(await canClose(owner.auth)).toBe(true);
    });

    test('a bot gains nothing from a channel allow, and still closes its own thread', async () => {
        const w = await world();
        const bot = await makeBot('ovcloser', [w.ch]);
        // Server-level @everyone has no ManageMessages; allowing it on @everyone in this channel must not hand it to a bot
        await everyoneOverride(w.ch, Permissions.ManageMessages, 0n);
        expect((await patch(w.ch, w.threadId, bot.auth, true)).status).toBe(403);
        const list = await ctx.request.get(`/channels/${w.ch}/threads`).set(bot.auth);
        expect(list.body.find((t: any) => t.id === w.threadId).canClose).toBe(false);
        // Its own thread: the author may always close and reopen
        const own = await ctx.request.post(`/channels/${w.ch}/messages`).set(bot.auth).send({ content: 'bot work' });
        expect(own.status).toBe(201);
        expect((await patch(w.ch, own.body.id, bot.auth, true)).status).toBe(200);
        expect((await patch(w.ch, own.body.id, bot.auth, false)).status).toBe(200);
    });

    test('a bot with ManageMessages on the server keeps it, and loses it where the channel denies it', async () => {
        const w = await world();
        await ctx.db.query('UPDATE roles SET permissions = permissions + $2 WHERE id = $1', [server.everyoneRoleId, Permissions.ManageMessages.toString()]);
        const bot = await makeBot('ovmanager', [w.ch]);
        expect((await patch(w.ch, w.threadId, bot.auth, true)).status).toBe(200);
        await patch(w.ch, w.threadId, owner.auth, false);
        await everyoneOverride(w.ch, 0n, Permissions.ManageMessages);
        expect((await patch(w.ch, w.threadId, bot.auth, true)).status).toBe(403);
    });
});

describe('permission relay polling needs channel view', () => {
    const relayBody = { relayId: 'abcde', toolName: 'Bash', description: 'List files', inputPreview: '{"command":"ls"}' };

    test('a bot removed from the channel is refused, as the POST path refuses it', async () => {
        const ch = server.generalChannelId;
        const bot = await makeBot('ovrelay', [ch]);
        const filed = await ctx.request.post(`/channels/${ch}/permission-relays`).set(bot.auth).send(relayBody);
        expect(filed.status).toBe(201);
        const url = `/channels/${ch}/permission-relays/${filed.body.id}`;
        expect((await ctx.request.get(url).set(bot.auth)).body).toEqual({ id: filed.body.id, relayId: 'abcde', status: 'pending' });
        expect((await ctx.request.delete(`/channels/${ch}/bots/${bot.id}`).set(owner.auth)).status).toBe(200);
        const poll = await ctx.request.get(url).set(bot.auth);
        expect(poll.status).toBe(403);
        expect(poll.body).toEqual({ error: 'Channel access denied' });
        expect((await ctx.request.post(`/channels/${ch}/permission-relays`).set(bot.auth).send(relayBody)).status).toBe(403);
    });
});

describe('deleting a file needs channel view, for the uploader too', () => {
    const upload = (auth: any, ch: string) => ctx.request.post('/files/upload').set(auth).field('channel_id', ch).attach('file', Buffer.from('hello'), 'hello.txt');

    test('an uploader who lost the channel cannot delete; one who can see it still can', async () => {
        const ch = await newChannel();
        const member = await authedUser(ctx.request, 'ovuploader');
        await joinViaInvite(ctx.request, owner.auth, member.auth, server.serverId);
        const first = await upload(member.auth, ch);
        const second = await upload(member.auth, ch);
        expect(first.status).toBe(201);
        expect(second.status).toBe(201);

        await memberOverride(ch, member.userId, 0n, Permissions.ViewChannel);
        const refused = await ctx.request.delete(`/files/${first.body.id}`).set(member.auth);
        expect(refused.status).toBe(403);
        expect(refused.body).toEqual({ error: 'Channel access denied' });
        const stillThere = await ctx.db.query('SELECT deleted_at FROM files WHERE id = $1', [first.body.id]);
        expect(stillThere.rows[0].deleted_at).toBeNull();

        await ctx.db.query('DELETE FROM channel_member_overrides WHERE channel_id = $1', [ch]);
        const ok = await ctx.request.delete(`/files/${first.body.id}`).set(member.auth);
        expect(ok.status).toBe(200);
        expect(ok.body).toEqual({ deleted: true });
        expect((await ctx.request.delete(`/files/${second.body.id}`).set(owner.auth)).status).toBe(200); // moderators unaffected
    });

    test('a moderator whose channel view is denied cannot delete another users file', async () => {
        const ch = await newChannel();
        const uploader = await authedUser(ctx.request, 'ovupl2');
        const mod = await authedUser(ctx.request, 'ovmod2');
        for (const u of [uploader, mod]) await joinViaInvite(ctx.request, owner.auth, u.auth, server.serverId);
        await role('Mods', Permissions.ManageMessages, mod);
        const file = await upload(uploader.auth, ch);
        expect(file.status).toBe(201);
        await memberOverride(ch, mod.userId, 0n, Permissions.ViewChannel);
        const refused = await ctx.request.delete(`/files/${file.body.id}`).set(mod.auth);
        expect(refused.status).toBe(403);
        expect(refused.body).toEqual({ error: 'Channel access denied' });
        expect((await ctx.db.query('SELECT deleted_at FROM files WHERE id = $1', [file.body.id])).rows[0].deleted_at).toBeNull();
        await ctx.db.query('DELETE FROM channel_member_overrides WHERE channel_id = $1', [ch]);
        expect((await ctx.request.delete(`/files/${file.body.id}`).set(mod.auth)).status).toBe(200);
    });

    test('bots cannot delete files at all, with or without channel access', async () => {
        const ch = await newChannel();
        const bot = await makeBot('ovfilebot', [ch]);
        const file = await upload(bot.auth, ch);
        expect(file.status, JSON.stringify(file.body)).toBe(201);
        expect((await ctx.request.delete(`/files/${file.body.id}`).set(bot.auth)).status).toBe(403);
        expect((await ctx.request.delete(`/channels/${ch}/bots/${bot.id}`).set(owner.auth)).status).toBe(200);
        expect((await ctx.request.delete(`/files/${file.body.id}`).set(bot.auth)).status).toBe(403);
    });
});
