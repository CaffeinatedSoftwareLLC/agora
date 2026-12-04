import { readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { Client, HttpError } from '../src/client.js';
import { claim, id } from './helpers.js';

let server: Server | undefined;
afterEach(async () => { if (server) { server.closeAllConnections(); await new Promise<void>(r => server!.close(() => r())); server = undefined; } });
async function fake(handler: (path: string, body: string, auth: string | undefined) => { status: number; body?: unknown }) {
    server = createServer(async (req, res) => {
        let body = ''; for await (const chunk of req) body += chunk;
        const response = handler(req.url!, body, req.headers.authorization);
        res.writeHead(response.status, { 'Content-Type': 'application/json' });
        res.end(response.body === undefined ? '' : JSON.stringify(response.body));
    });
    await new Promise<void>(r => server!.listen(0, '127.0.0.1', r));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('bad address');
    return `http://127.0.0.1:${address.port}`;
}
describe('HTTP contract against a fake local server', () => {
    it('posts a live-output batch once with the claim token, and reads whether it is still on', async () => {
        const seen: Array<{ path: string; body: any }> = [];
        const url = await fake((path, body) => { seen.push({ path, body: JSON.parse(body) }); return { status: 200, body: { ok: true, enabled: seen.length < 2 } }; });
        const client = new Client(url, 'ah_test', fetch, undefined, 1);
        const run = claim();
        expect(await client.stream(run, [{ type: 'text', message: 'm', delta: 'hi' }])).toBe(true);
        expect(await client.stream(run, [{ type: 'step', step: 's', state: 'start', tool: 'Read', label: 'Read a' }])).toBe(false);
        expect(seen[0]).toEqual({ path: `/agent-hosts/@me/runs/${id(1)}/stream`, body: { claimToken: 'rt_test', events: [{ type: 'text', message: 'm', delta: 'hi' }] } });
    });
    it('a 404 from an older server surfaces as an HttpError the streamer treats as "stop"', async () => {
        const url = await fake(() => ({ status: 404, body: { error: 'not_found' } }));
        await expect(new Client(url, 'ah_test', fetch, undefined, 1).stream(claim(), [{ type: 'text', message: 'm', delta: 'x' }])).rejects.toMatchObject({ status: 404 });
    });
    it('claims workspace commands once and retries only their result report',async()=>{
        const cmd={id:id(20),claimToken:'claim-token',sessionId:id(2),profile:'builder',workdirAlias:'agora',action:'diff',payload:{path:'a.ts'}};
        let claims=0,reports=0;const bodies:string[]=[];
        const url=await fake((path,body,auth)=>{
            expect(auth).toBe('AgentHost ah_test');
            if(path.includes('/next')) { claims++; return {status:200,body:cmd}; }
            expect(path).toBe(`/agent-hosts/@me/workspace-commands/${cmd.id}/result`);reports++;bodies.push(body);
            return {status:reports===1?503:200,body:{ok:true}};
        });
        const client=new Client(url,'ah_test',fetch,undefined,1);const c=await client.claimWorkspaceCommand();
        expect(claims).toBe(1);await client.workspaceCommandResult(c!,true,{diff:'+hello'});
        expect(reports).toBe(2);expect(bodies[0]).toBe(bodies[1]);expect(JSON.parse(bodies[0]).claimToken).toBe(cmd.claimToken);
    });
    it('asks for commit_check and parses a commit_check claim; a bad sha is rejected',async()=>{
        const good={id:id(22),claimToken:'claim-token',sessionId:id(2),profile:'builder',workdirAlias:'agora',action:'commit_check',payload:{sha:'abcdef1',receiptId:id(3)}};
        let seen='';let body:any=good;
        const url=await fake((path)=>{seen=path;return {status:200,body};});
        const client=new Client(url,'ah_test',fetch,undefined,1);
        await expect(client.claimWorkspaceCommand()).resolves.toMatchObject({action:'commit_check',payload:{sha:'abcdef1',receiptId:id(3)}});
        expect(seen).toBe('/agent-hosts/@me/workspace-commands/next?caps=commit_check');
        body={...good,payload:{sha:'--all',receiptId:id(3)}};
        await expect(client.claimWorkspaceCommand()).rejects.toThrow();
    });
    it('accepts every workspace action the server can queue (#145: pr_status was missing)', async () => {
        // The server's own list, so a new action there fails here until the host parses it
        const route = readFileSync(new URL('../../src/routes/workspace-review.ts', import.meta.url), 'utf8');
        const actions = JSON.parse(route.match(/action: \{ type: 'string', enum: (\[[^\]]+\])/)![1].replace(/'/g, '"')) as string[];
        expect(actions).toContain('pr_status');
        // The receipts ledger queues one more, read-only, outside that route (src/lib/commit-check.ts)
        const ledger = readFileSync(new URL('../../src/lib/commit-check.ts', import.meta.url), 'utf8');
        expect(ledger).toContain(`'commit_check'`);
        actions.push('commit_check');
        for (const action of actions) {
            const cmd = { id: id(21), claimToken: 'claim-token', sessionId: id(2), profile: 'builder', workdirAlias: 'agora', action, payload: {} };
            const url = await fake(() => ({ status: 200, body: cmd }));
            await expect(new Client(url, 'ah_test', fetch, undefined, 1).claimWorkspaceCommand(), action).resolves.toMatchObject({ action });
            server!.closeAllConnections(); await new Promise<void>(r => server!.close(() => r())); server = undefined;
        }
    });
    it('discovers eligible posts and uploads multipart bytes with host and claim credentials', async () => {
        const c = claim(); let uploads = 0;
        const url = await fake((path, body, auth) => {
            expect(auth).toBe('AgentHost ah_test');
            if (path.endsWith('/discover')) {
                expect(JSON.parse(body)).toEqual({ claimToken: c.run.claimToken });
                return { status: 200, body: { maxBytes: 100, messages: [{ id: 'm1', content: '`a.png`' }] } };
            }
            expect(path).toBe(`/agent-hosts/@me/runs/${c.run.id}/images`);
            expect(body).toContain('name="claimToken"'); expect(body).toContain(c.run.claimToken);
            expect(body).toContain('name="messageId"'); expect(body).toContain('m1');
            expect(body).toContain('name="reference"'); expect(body).toContain('a.png');
            expect(body).toContain('filename="a.png"'); expect(body).toContain('image-bytes'); uploads++;
            return { status: 201, body: { ok: true } };
        });
        const client = new Client(url, 'ah_test');
        expect((await client.imageMessages(c)).messages).toHaveLength(1);
        await client.uploadImage(c, { messageId: 'm1', reference: 'a.png', filename: 'a.png', buffer: Buffer.from('image-bytes') });
        expect(uploads).toBe(1);
    });
    it('claims once, records send time and sends only AgentHost credentials', async () => {
        let calls = 0;
        const url = await fake((path, body, auth) => {
            calls++; expect(path).toBe('/agent-hosts/@me/runs/next?wait=25');
            expect(body).toBe(''); expect(auth).toBe('AgentHost ah_test.secret');
            return { status: 200, body: claim() };
        });
        const client = new Client(url, 'ah_test.secret', fetch, () => 123);
        expect(await client.claim()).toMatchObject({ sentAt: 123, claim: { run: { claimToken: 'rt_test' } } });
        expect(calls).toBe(1);
    });
    it('returns null on 204 and does not retry failed claims', async () => {
        let status = 204; let calls = 0;
        const url = await fake(() => { calls++; return { status }; });
        const client = new Client(url, 'ah_test'); expect(await client.claim()).toBeNull();
        status = 503; await expect(client.claim()).rejects.toMatchObject({ status: 503 }); expect(calls).toBe(2);
    });
    it('retries lost/transient terminal reports with identical bodies; stops on fencing/auth', async () => {
        const bodies: string[] = []; let status = 503;
        const url = await fake((path, body) => {
            bodies.push(body);
            expect(path).toContain('/complete');
            return { status: bodies.length === 2 ? 200 : status, body: { ok: true } };
        });
        const client = new Client(url, 'ah_test', fetch, undefined, 1);
        const body = { claimToken: 'rt_test', nativeSessionId: null, tokensUsed: 10, summary: 'Done', changedPaths: ['src/a.ts'] };
        await client.complete(claim(), body); expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]);
        status = 409; await expect(client.complete(claim(), body)).rejects.toBeInstanceOf(HttpError); expect(bodies).toHaveLength(3);
        status = 401; await expect(client.complete(claim(), body)).rejects.toMatchObject({ status: 401 }); expect(bodies).toHaveLength(4);
    });
    it('heartbeats are parsed, invalid responses cannot extend a lease', async () => {
        let body: unknown = { cancel: false, leaseUntil: '2026-10-17T21:03:00.000Z' };
        const url = await fake(() => ({ status: 200, body })); const client = new Client(url, 'ah_test');
        expect(await client.heartbeat(claim())).toMatchObject({ cancel: false });
        body = { cancel: true, reason: 'paused' }; expect(await client.heartbeat(claim())).toMatchObject({ cancel: true });
        body = { cancel: false }; await expect(client.heartbeat(claim())).rejects.toThrow();
    });
    it('aborts pending calls and never follows an authorization-bearing redirect', async () => {
        const fetcher = async (_url: unknown, options: RequestInit) => {
            expect(options.redirect).toBe('error'); options.signal!.throwIfAborted(); throw new Error('network');
        };
        const client = new Client('http://localhost:1', 'ah_test', fetcher as typeof fetch);
        const controller = new AbortController(); controller.abort();
        await expect(client.claim(controller.signal)).rejects.toThrow();
    });
});


it('sends cumulative token usage with a heartbeat', async () => {
    const url = await fake((_path, body) => {
        expect(JSON.parse(body)).toEqual({ claimToken: 'rt_test', tokensUsed: 123 });
        return { status: 200, body: { cancel: true, reason: 'shelved' } };
    });
    expect(await new Client(url, 'ah_test').heartbeat(claim(), undefined, 123)).toMatchObject({ cancel: true });
});
