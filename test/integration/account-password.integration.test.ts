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

    test('the kept socket follows the new session: a second change keeps it, a sign-out ends it', async () => {
        const mine = await connect(alice.token);
        const first = await change(alice, { newPassword: NEW, password: OLD });
        expect(first.status, JSON.stringify(first.body)).toBe(200);
        const auth = { Authorization: `Bearer ${first.body.accessToken}` };

        const second = await ctx.request.put('/users/@me/password').set(auth).send({ newPassword: 'a-third-password-1', password: NEW });
        expect(second.status, JSON.stringify(second.body)).toBe(200);
        expect(mine.connected).toBe(true);

        const cut = new Promise<string>(resolve => mine.once('disconnect', reason => resolve(reason)));
        const out = await ctx.request.post('/auth/logout').set({ Authorization: `Bearer ${second.body.accessToken}` });
        expect(out.status).toBe(200);
        await cut;
        expect(mine.connected).toBe(false);
    });

    test('a browser session keeps its session id, so its CSRF token still works', async () => {
        const signIn = await ctx.request.post('/auth/login').set('X-Agora-Session', 'cookie').send({ login: 'pw_alice', password: OLD });
        expect(signIn.status).toBe(200);
        const cookies = ([] as string[]).concat(signIn.headers['set-cookie'] ?? []);
        const value = (name: string, from: string[]) => from.map(c => c.split(';')[0]).find(c => c.startsWith(`${name}=`))?.slice(name.length + 1) ?? '';
        const names = cookies.map(c => c.split('=')[0]);
        const csrfName = names.find(n => /csrf/i.test(n))!;
        const sessionName = names.find(n => n !== csrfName)!;
        const csrf = value(csrfName, cookies);
        const jar = (from: string[]) => [`${sessionName}=${value(sessionName, from)}`, `${csrfName}=${value(csrfName, from)}`].join('; ');

        const res = await ctx.request.put('/users/@me/password').set('Cookie', jar(cookies)).set('X-Agora-Session', 'cookie').set('X-CSRF-Token', csrf)
            .send({ newPassword: NEW, password: OLD });
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.body.accessToken).toBeUndefined();
        const after = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
        // The same CSRF token: the session id did not change
        expect(value(csrfName, after)).toBe(csrf);
        // The old cookie is dead, the new one works with the same CSRF token
        expect((await ctx.request.get('/auth/session').set('Cookie', jar(cookies))).status).toBe(401);
        expect((await ctx.request.get('/auth/session').set('Cookie', jar(after))).status).toBe(200);
        expect((await ctx.request.post('/auth/logout-all').set('Cookie', jar(after)).set('X-CSRF-Token', csrf)).status).toBe(200);
    });
});
