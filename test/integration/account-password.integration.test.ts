import { io, Socket } from 'socket.io-client';
import { setupTestApp, authedUser, cleanDatabase } from '../helpers';
import { SoftPasskey } from '../webauthn-authenticator';

// Changing your own password (PUT /users/@me/password, docs/account-password.md)
let ctx: Awaited<ReturnType<typeof setupTestApp>>;
type User = Awaited<ReturnType<typeof authedUser>>;
let alice: User;
const ORIGIN = 'http://localhost:5173';
const OLD = 'TestPass123!';
const NEW = 'a-new-password-9';

const sockets: Socket[] = [];
beforeAll(async () => { ctx = await setupTestApp(); await ctx.app.listen({ host: '127.0.0.1', port: 4999 }); });
afterEach(() => { for (const s of sockets.splice(0)) s.disconnect(); });
afterAll(async () => { await ctx.close(); });

async function connect(token: string) {
    const socket = io('http://localhost:4999', { transports: ['websocket'], auth: { token }, autoConnect: false, reconnection: false });
    sockets.push(socket);
    const ready = new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Missing Ready')), 4000);
        socket.once('Ready', () => { clearTimeout(timer); resolve(); });
    });
    socket.connect();
    await ready;
    return socket;
}
beforeEach(async () => {
    await cleanDatabase(ctx.db);
    alice = await authedUser(ctx.request, 'pw_alice');
});

const change = (user: User, body: Record<string, unknown>) => ctx.request.put('/users/@me/password').set(user.auth).send(body);
const login = (password: string) => ctx.request.post('/auth/login').send({ login: 'pw_alice', password });

async function addPasskey(user: User) {
    const key = new SoftPasskey({ origin: ORIGIN });
    const reg = await ctx.request.post('/auth/passkeys/register/options').set(user.auth).set('Origin', ORIGIN).send();
    const res = await ctx.request.post('/auth/passkeys/register/verify').set(user.auth).set('Origin', ORIGIN)
        .send({ flowId: reg.body.flowId, name: 'Phone', response: key.register(reg.body.options) });
    expect(res.status).toBe(201);
    return key;
}

describe('PUT /users/@me/password', () => {
    test('needs the current password or a passkey, and a new password of 8 characters or more', async () => {
        expect((await ctx.request.put('/users/@me/password').send({ newPassword: NEW, password: OLD })).status).toBe(401);
        expect((await change(alice, { newPassword: NEW })).status).toBe(400);
        expect((await change(alice, { newPassword: 'short', password: OLD })).status).toBe(400);
        const wrong = await change(alice, { newPassword: NEW, password: 'not-the-password' });
        expect(wrong.status).toBe(403);
        expect(wrong.body.error).toBe('reauth_failed');
        expect((await login(OLD)).status).toBe(200);
    });

    test('with the current password: the new one signs in, the old one does not, older sessions end', async () => {
        const res = await change(alice, { newPassword: NEW, password: OLD });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.changed).toBe(true);
        expect(typeof res.body.accessToken).toBe('string');

        expect((await login(OLD)).status).toBe(401);
        expect((await login(NEW)).status).toBe(200);
        // The token from before the change is dead; the one the change returned works
        expect((await ctx.request.get('/auth/session').set(alice.auth)).status).toBe(401);
        expect((await ctx.request.get('/auth/session').set({ Authorization: `Bearer ${res.body.accessToken}` })).status).toBe(200);
    });

    test('with a passkey instead of the password, for someone who no longer knows it', async () => {
        const key = await addPasskey(alice);
        const flow = await ctx.request.post('/users/@me/password/passkey-options').set(alice.auth).set('Origin', ORIGIN).send();
        expect(flow.status, JSON.stringify(flow.body)).toBe(200);
        const res = await change(alice, { newPassword: NEW, passkey: { flowId: flow.body.flowId, response: key.authenticate(flow.body.options) } });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect((await login(NEW)).status).toBe(200);
        expect((await login(OLD)).status).toBe(401);
    });

    test("someone else's passkey ceremony or passkey is refused", async () => {
        const key = await addPasskey(alice);
        const bob = await authedUser(ctx.request, 'pw_bob');
        const bobKey = await addPasskey(bob);

        const bobFlow = await ctx.request.post('/users/@me/password/passkey-options').set(bob.auth).set('Origin', ORIGIN).send();
        const stolen = await change(alice, { newPassword: NEW, passkey: { flowId: bobFlow.body.flowId, response: key.authenticate(bobFlow.body.options) } });
        expect(stolen.status).toBe(403);
        expect(stolen.body.error).toBe('challenge_invalid');

        const flow = await ctx.request.post('/users/@me/password/passkey-options').set(alice.auth).set('Origin', ORIGIN).send();
        const other = await change(alice, { newPassword: NEW, passkey: { flowId: flow.body.flowId, response: bobKey.authenticate(flow.body.options) } });
        expect(other.status).toBe(403);
        expect((await login(OLD)).status).toBe(200);
    });

    test('without a passkey on this address the options call says so', async () => {
        const res = await ctx.request.post('/users/@me/password/passkey-options').set(alice.auth).set('Origin', ORIGIN).send();
        expect(res.status).toBe(404);
        expect(res.body.error).toBe('no_passkeys');
    });

    test('the session that changed it keeps its open socket; another session of the account is cut off', async () => {
        const mine = await connect(alice.token);
        const other = await login(OLD);
        const theirs = await connect(other.body.accessToken);
        const cut = new Promise<string>(resolve => theirs.once('disconnect', reason => resolve(reason)));

        const res = await change(alice, { newPassword: NEW, password: OLD });
        expect(res.status, JSON.stringify(res.body)).toBe(200);

        await cut;
        expect(theirs.connected).toBe(false);
        expect(mine.connected).toBe(true);
    });
});
