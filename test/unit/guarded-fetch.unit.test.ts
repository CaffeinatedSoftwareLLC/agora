import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import { createServer as createTcp, type AddressInfo } from 'node:net';
import { postDecision } from '../../src/ai/adapters/decide-http';
import { guardedFetch, setGuardedFetchForTests } from '../../src/lib/guarded-fetch';
import { openaiAdapter } from '../../src/ai/adapters/openai';

// The vitest setup file routes guardedFetch through the global fetch (adapter tests stub
// it). These tests need the real guard, so they switch that off.

let server: Server;
let port: number;
let hits: { method?: string; url?: string; host?: string; body: string }[];

beforeAll(async () => {
    server = createServer((req, res) => {
        let body = '';
        req.on('data', c => { body += c; });
        req.on('end', () => {
            hits.push({ method: req.method, url: req.url, host: req.headers.host, body });
            if (req.url === '/redirect') { res.writeHead(302, { location: 'http://127.0.0.1:9/x' }); return res.end(); }
            if (req.url === '/hang') return;
            if (req.url === '/slowbody') { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('first'); return; }
            if (req.url === '/gzip') { res.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' }); return res.end(gzipSync('{"ok":true}')); }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ echoed: body }));
        });
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
});
afterAll(async () => { await new Promise(r => server.close(r)); });
beforeEach(() => { hits = []; setGuardedFetchForTests({ transport: null }); });
afterEach(() => { setGuardedFetchForTests({ resolver: null }); });

describe('guardedFetch', () => {
    it('does not reach a private address that DNS returns after the check (rebinding)', async () => {
        // First answer: public. Any later answer: the loopback server. A fetch that resolves
        // twice connects to the second one.
        let calls = 0;
        setGuardedFetchForTests({ resolver: async () => (++calls === 1 ? ['93.184.216.34'] : ['127.0.0.1']) });
        await expect(guardedFetch({}, `http://rebind.test:${port}/secret`, { redirect: 'manual', signal: AbortSignal.timeout(1500) }))
            .rejects.toThrow();
        expect(hits).toEqual([]);
        expect(calls).toBe(1);
    });

    it('refuses a name that resolves to a private address without connecting', async () => {
        setGuardedFetchForTests({ resolver: async () => ['8.8.8.8', '127.0.0.1'] });
        await expect(guardedFetch({}, `http://mixed.test:${port}/`, { redirect: 'manual' })).rejects.toThrow(/private or local/);
        expect(hits).toEqual([]);
    });

    it('refuses a private literal address unless private targets are allowed', async () => {
        await expect(guardedFetch({}, `http://127.0.0.1:${port}/`, { redirect: 'manual' })).rejects.toThrow(/private or local/);
        expect(hits).toEqual([]);
        const res = await guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/`, { redirect: 'manual' });
        expect(res.status).toBe(200);
        expect(hits).toHaveLength(1);
    });

    it('with private targets allowed, connects to the resolved address and keeps the Host name, body and method', async () => {
        setGuardedFetchForTests({ resolver: async () => ['127.0.0.1'] });
        const res = await guardedFetch({ allowPrivate: true }, `http://ollama.test:${port}/v1/chat`, {
            method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ a: 1 }),
        });
        expect(await res.json()).toEqual({ echoed: '{"a":1}' });
        expect(hits[0]).toMatchObject({ method: 'POST', url: '/v1/chat', host: `ollama.test:${port}` });
    });

    it('returns a 3xx for the caller to refuse (manual) and throws for redirect: error; never follows', async () => {
        const res = await guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/redirect`, { redirect: 'manual' });
        expect(res.status).toBe(302);
        expect(res.headers.get('location')).toBe('http://127.0.0.1:9/x');
        await expect(guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/redirect`, { redirect: 'error' })).rejects.toThrow('fetch failed');
        await expect(guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/`, {})).rejects.toThrow(/redirect/);
    });

    it('decodes a gzip body', async () => {
        const res = await guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/gzip`, { redirect: 'manual' });
        expect(await res.json()).toEqual({ ok: true });
    });

    it('serialises FormData bodies with a multipart boundary', async () => {
        const form = new FormData();
        form.append('model', 'whisper-1');
        const res = await guardedFetch({ allowPrivate: true }, `http://127.0.0.1:${port}/f`, { method: 'POST', redirect: 'manual', body: form });
        expect(((await res.json()) as any).echoed).toContain('name="model"');
    });
});

describe('adapters use the guard', () => {
    it('an OpenAI-compatible base URL on a private address is not contacted by default', async () => {
        const result = await openaiAdapter.testConnection({ baseUrl: `http://127.0.0.1:${port}/v1` }, 'm', 'tts');
        expect(result.ok).toBe(false);
        expect(hits).toEqual([]);
    });

    it('is contacted when the instance allows private base URLs', async () => {
        const result = await openaiAdapter.testConnection({ baseUrl: `http://127.0.0.1:${port}/v1`, allowPrivate: true }, 'm', 'tts');
        expect(result.ok).toBe(true);
        expect(hits).toHaveLength(1);
    });
});

describe('guardedFetch aborts and odd statuses', () => {
    const url = (p: string) => `http://127.0.0.1:${port}${p}`;
    const guard = { allowPrivate: true };

    it('rejects with TimeoutError when AbortSignal.timeout fires, like fetch', async () => {
        const err = await guardedFetch(guard, url('/hang'), { redirect: 'manual', signal: AbortSignal.timeout(100) }).catch(e => e);
        expect(err.name).toBe('TimeoutError');
    });

    it('rejects with AbortError on a manual abort, before and during the request', async () => {
        const before = new AbortController(); before.abort();
        expect((await guardedFetch(guard, url('/hang'), { redirect: 'manual', signal: before.signal }).catch(e => e)).name).toBe('AbortError');
        const during = new AbortController();
        const pending = guardedFetch(guard, url('/hang'), { redirect: 'manual', signal: during.signal }).catch(e => e);
        setTimeout(() => during.abort(), 50);
        expect((await pending).name).toBe('AbortError');
    });

    it('errors the body stream with the signal reason when aborted mid-body', async () => {
        const ac = new AbortController();
        const res = await guardedFetch(guard, url('/slowbody'), { redirect: 'manual', signal: ac.signal });
        const reader = res.body!.getReader();
        expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
        setTimeout(() => ac.abort(), 50);
        expect(((await reader.read().catch(e => e)) as Error).name).toBe('AbortError');
        const t = await guardedFetch(guard, url('/slowbody'), { redirect: 'manual', signal: AbortSignal.timeout(150) });
        const r2 = t.body!.getReader(); await r2.read();
        expect(((await r2.read().catch(e => e)) as Error).name).toBe('TimeoutError');
    });

    it('rejects (does not crash) when the server sends a status Response refuses', async () => {
        const raw = createTcp(sock => { sock.once('data', () => sock.end('HTTP/1.1 600 Weird\r\ncontent-length: 0\r\n\r\n')); });
        await new Promise<void>(r => raw.listen(0, '127.0.0.1', r));
        try {
            const err = await guardedFetch(guard, `http://127.0.0.1:${(raw.address() as AddressInfo).port}/`, { redirect: 'manual' }).catch(e => e);
            expect(err).toBeInstanceOf(Error);
        } finally { await new Promise(r => raw.close(r)); }
    });

    it('a decision call that times out through the real guard is a timeout, not transient', async () => {
        const err = await postDecision({
            provider: 'Test', url: url('/hang'), allowPrivate: true, headers: {}, body: {}, timeoutMs: 150,
            retryable: new Set(), secrets: [], errorMessage: t => t,
        }).catch(e => e);
        expect(err).toMatchObject({ kind: 'timeout' });
    });
});
