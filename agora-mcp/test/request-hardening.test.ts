import { describe, it, expect, vi, afterEach } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { AgoraApi, AgoraApiError, MAX_BINARY_BYTES, MAX_ERROR_BYTES, MAX_TEXT_BYTES } from '../src/api.js';
import { checkInstanceUrl } from '../src/config.js';

const ULID = '01HZX3K9Q2M4N5P6R7S8T9V0WX';
const json = (body: unknown, init: ResponseInit = {}) =>
    new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init });

afterEach(() => { vi.unstubAllGlobals(); });

describe('ids in request paths', () => {
    it.each(['..', '.', '', 'a/b', 'a?x=1', 'a#b', '%2e%2e', 'a b'])('refuses %j before any fetch', async (id) => {
        const fetchMock = vi.fn(async () => json({}));
        vi.stubGlobal('fetch', fetchMock);
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        await expect(api.readFileText(id)).rejects.toThrow(/Invalid id/);
        await expect(api.readFileImage(id)).rejects.toThrow(/Invalid id/);
        await expect(api.getRun(id)).rejects.toThrow(/Invalid id/);
        await expect(api.updateTask('C1', id, {} as never)).rejects.toThrow(/Invalid id/);
        await expect(api.getPreviewScreenshot('C1', id)).rejects.toThrow(/Invalid id/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('lets a normal ULID through', async () => {
        const fetchMock = vi.fn(async () => json({ id: ULID }));
        vi.stubGlobal('fetch', fetchMock);
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        await api.getRun(ULID);
        expect(String((fetchMock.mock.calls[0] as unknown as [string])[0])).toBe(`https://agora.example.com/runtime/runs/${ULID}`);
    });
});

describe('instance address', () => {
    /** A fresh copy of config.ts, so the once-per-process warning starts unset. */
    async function fresh() {
        vi.resetModules();
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
        return { ...(await import('../src/config.js')), spy };
    }

    it('neither warns nor throws for https and loopback http', async () => {
        const { checkInstanceUrl: check, spy } = await fresh();
        try {
            for (const url of ['https://agora.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
                expect(() => check(url, {})).not.toThrow();
            }
            expect(spy).not.toHaveBeenCalled();
        } finally { spy.mockRestore(); }
    });

    it('accepts remote http and warns once, naming the variable', async () => {
        const { checkInstanceUrl: check, spy } = await fresh();
        try {
            expect(() => check('http://api:3000', {})).not.toThrow();
            expect(() => check('http://10.0.0.6:3000', {})).not.toThrow();
            expect(spy).toHaveBeenCalledTimes(1);
            expect(String(spy.mock.calls[0][0])).toContain('AGORA_ALLOW_INSECURE_HTTP=1');
        } finally { spy.mockRestore(); }
    });

    it('the AgoraApi constructor warns once, from its own environment', async () => {
        vi.stubEnv('AGORA_ALLOW_INSECURE_HTTP', '');
        const { spy } = await fresh();
        try {
            const { AgoraApi: Api } = await import('../src/api.js');
            expect(() => new Api('http://api:3000', 'bot_x')).not.toThrow();
            expect(spy).toHaveBeenCalledTimes(1);
        } finally { spy.mockRestore(); vi.unstubAllEnvs(); }
    });

    it('does not warn with AGORA_ALLOW_INSECURE_HTTP=1, and can be asked to stay silent', async () => {
        const { checkInstanceUrl: check, spy } = await fresh();
        try {
            expect(() => check('http://10.0.0.5:3000', { AGORA_ALLOW_INSECURE_HTTP: '1' })).not.toThrow();
            expect(() => check('http://10.0.0.5:3000', {}, { warn: false })).not.toThrow();
            expect(spy).not.toHaveBeenCalled();
        } finally { spy.mockRestore(); }
    });

    it('refuses other schemes and malformed addresses', async () => {
        const { checkInstanceUrl: check, spy } = await fresh();
        try {
            expect(() => check('ftp://agora.example.com', {})).toThrow(/https:\/\/ or http:\/\//);
            expect(() => check('not a url', {})).toThrow(/not a valid URL/);
            expect(() => new AgoraApi('file:///etc/passwd', 'bot_x')).toThrow();
        } finally { spy.mockRestore(); }
    });

    it('agora-mcp http checks --api at start', async () => {
        const { checkInstanceUrl: _c, spy } = await fresh();
        try {
            const { httpOptionsFrom } = await import('../src/http.js');
            expect(() => httpOptionsFrom(['--api', 'ftp://x'], {})).toThrow(/https:\/\/ or http:\/\//);
            expect(() => httpOptionsFrom([], { AGORA_API_URL: 'nonsense' })).toThrow(/not a valid URL/);
            expect(httpOptionsFrom([], { AGORA_API_URL: 'http://api:3000' }).apiUrl).toBe('http://api:3000');
        } finally { spy.mockRestore(); }
    });
});

describe('responses', () => {
    it('does not follow redirects', async () => {
        const fetchMock = vi.fn(async () => json({}));
        vi.stubGlobal('fetch', fetchMock);
        await new AgoraApi('https://agora.example.com', 'bot_x').getRun(ULID);
        expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1].redirect).toBe('error');
    });

    it('throws when a declared content-length is over the cap', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => json({}, { headers: { 'content-type': 'application/json', 'content-length': String(MAX_TEXT_BYTES + 1) } })));
        await expect(new AgoraApi('https://agora.example.com', 'bot_x').getRun(ULID)).rejects.toThrow(/larger than 32 MiB/);
    });

    it('throws when a streamed body goes over the cap without a content-length', async () => {
        const chunk = new Uint8Array(8 * 1024 * 1024);
        let sent = 0;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) { if (sent++ < 5) controller.enqueue(chunk); else controller.close(); },
        });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })));
        await expect(new AgoraApi('https://agora.example.com', 'bot_x').getRun(ULID)).rejects.toThrow(/larger than 32 MiB/);
    });
});

describe('every id sink', () => {
    it('refuses ".." on every method that puts an id in a path, with no fetch', async () => {
        const fetchMock = vi.fn(async () => json({}));
        vi.stubGlobal('fetch', fetchMock);
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        const bad = '..';
        const calls: Array<() => Promise<unknown>> = [
            () => api.updateTask('C', bad, {}),
            () => api.startTask('C', bad),
            () => api.receipts('C', { threadId: bad }),
            () => api.attachReceiptEvidence('C', bad, {}),
            () => api.handoffAnswer('C', bad, { action: 'accept' }),
            () => api.getReplies('C', bad),
            () => api.getThreadNow('C', bad, ULID),
            () => api.sendReply('C', bad, 'x'),
            () => api.setThreadClosed('C', bad, true),
            () => api.updateThreadCursor(bad, ULID),
            () => api.readFileText(bad),
            () => api.readFileImage(bad),
            () => api.getPermissionRelay('C', bad),
            () => api.postFile('C', ULID, 'x', { threadId: bad, idempotencyKey: 'k' }),
            () => api.postArtifact('C', { artifact: { content: 'x' } }, { threadId: bad }),
            () => api.getArtifact('C', bad),
            () => api.getArtifactVersion('C', bad, 1),
            () => api.getPreview('C', bad),
            () => api.getPreviewScreenshot('C', bad),
            () => api.getRun(bad),
        ];
        expect(calls.length).toBe(20);
        for (const call of calls) await expect(call()).rejects.toThrow(/Invalid id/);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it('getArtifactVersion rejects versions that are not whole numbers from 1', async () => {
        const fetchMock = vi.fn(async () => json({}));
        vi.stubGlobal('fetch', fetchMock);
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        for (const v of [0, -1, 1.5, NaN]) await expect(api.getArtifactVersion('C', ULID, v)).rejects.toThrow(/Invalid artifact version/);
        expect(fetchMock).not.toHaveBeenCalled();
        await api.getArtifactVersion('C', ULID, 1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });
});

describe('a real redirect', () => {
    it('is explained, with the address, instead of "fetch failed"', async () => {
        const server = createServer((_req, res) => { res.writeHead(308, { Location: 'https://example.com/x' }); res.end(); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        try {
            const api = new AgoraApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'bot_x');
            const err = await api.getRun(ULID).catch(e => e as Error);
            expect(err.message).toMatch(/answered with a redirect/);
            expect(err.message).toContain('http://127.0.0.1:');
            expect(err.message).toContain('change it to https://');
        } finally { await new Promise(resolve => server.close(resolve)); }
    });
});

describe('response caps', () => {
    const big = (n: number) => ({ 'content-length': String(n) });

    it('caps a screenshot at 64 MiB', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(4), { status: 200, headers: big(MAX_BINARY_BYTES + 1) })));
        await expect(new AgoraApi('https://agora.example.com', 'bot_x').getPreviewScreenshot('C', ULID)).rejects.toThrow(/larger than 64 MiB/);
    });

    it('caps getThreadNow and submitRun', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('[]', { status: 200, headers: { 'content-type': 'application/json', ...big(MAX_TEXT_BYTES + 1) } })));
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        await expect(api.getThreadNow('C', ULID, ULID)).rejects.toThrow(/larger than 32 MiB/);
        await expect(api.submitRun({ code: 'x', channelId: 'C' })).rejects.toThrow(/larger than 32 MiB/);
    });

    it('an oversized error body still gives an error with the status', async () => {
        vi.stubGlobal('fetch', vi.fn(async () => new Response('x', { status: 500, headers: big(MAX_ERROR_BYTES + 1) })));
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        const err = await api.getRun(ULID).catch(e => e);
        expect(err).toBeInstanceOf(AgoraApiError);
        expect(err.status).toBe(500);
        await expect(api.submitRun({ code: 'x', channelId: 'C' })).rejects.toThrow(/Agora API 500 POST \/runtime\/runs/);
    });

    it('cancels the body of a failed getThreadNow and screenshot', async () => {
        const cancel = vi.fn();
        const body = () => new ReadableStream({ cancel });
        vi.stubGlobal('fetch', vi.fn(async () => new Response(body(), { status: 404 })));
        const api = new AgoraApi('https://agora.example.com', 'bot_x');
        await expect(api.getThreadNow('C', ULID, ULID)).rejects.toThrow(/404/);
        await expect(api.getPreviewScreenshot('C', ULID)).rejects.toThrow(/404/);
        expect(cancel).toHaveBeenCalledTimes(2);
    });
});
