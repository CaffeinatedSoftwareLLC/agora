import { describe, it, expect, vi, afterEach } from 'vitest';
import { AgoraApi, MAX_TEXT_BYTES } from '../src/api.js';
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
    const warn = () => vi.spyOn(console, 'error').mockImplementation(() => {});

    it('neither warns nor throws for https and loopback http', () => {
        const spy = warn();
        try {
            for (const url of ['https://agora.example.com', 'http://localhost:3000', 'http://127.0.0.1:3000', 'http://[::1]:3000']) {
                expect(() => checkInstanceUrl(url, {})).not.toThrow();
            }
            expect(spy).not.toHaveBeenCalled();
        } finally { spy.mockRestore(); }
    });

    it('accepts remote http and warns once, naming the variable', () => {
        const spy = warn();
        try {
            expect(() => new AgoraApi('http://api:3000', 'bot_x')).not.toThrow();
            expect(() => checkInstanceUrl('http://10.0.0.6:3000', {})).not.toThrow();
            expect(spy).toHaveBeenCalledTimes(1);
            expect(String(spy.mock.calls[0][0])).toContain('AGORA_ALLOW_INSECURE_HTTP=1');
        } finally { spy.mockRestore(); }
    });

    it('does not warn with AGORA_ALLOW_INSECURE_HTTP=1', async () => {
        vi.resetModules();
        const { checkInstanceUrl: fresh } = await import('../src/config.js');
        const spy = warn();
        try {
            expect(() => fresh('http://10.0.0.5:3000', { AGORA_ALLOW_INSECURE_HTTP: '1' })).not.toThrow();
            expect(spy).not.toHaveBeenCalled();
        } finally { spy.mockRestore(); }
    });

    it('refuses other schemes', () => {
        expect(() => checkInstanceUrl('ftp://agora.example.com', {})).toThrow(/https:\/\/ or http:\/\//);
        expect(() => new AgoraApi('file:///etc/passwd', 'bot_x')).toThrow();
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
