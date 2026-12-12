import { describe, it, expect } from 'vitest';
import Fastify from 'fastify';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseTrustProxy } from '../../src/config';

const ROOT = join(__dirname, '..', '..');

/** The address the API's rate limits would key on for a request from `peer` carrying `xff`. */
async function seenIp(trustProxy: ReturnType<typeof parseTrustProxy>, peer: string, xff?: string): Promise<string> {
    const app = Fastify({ trustProxy });
    app.get('/ip', async (req) => req.ip);
    const res = await app.inject({ method: 'GET', url: '/ip', remoteAddress: peer, headers: xff ? { 'x-forwarded-for': xff } : {} });
    await app.close();
    return res.body;
}

describe('TRUST_PROXY parsing', () => {
    it('keeps true, false, hop counts and lists apart', () => {
        expect(parseTrustProxy(undefined)).toBe(false);
        expect(parseTrustProxy('')).toBe(false);
        expect(parseTrustProxy('false')).toBe(false);
        expect(parseTrustProxy('0')).toBe(false);
        expect(parseTrustProxy('true')).toBe(true);
        const two = parseTrustProxy('2') as (a: string, hop: number) => boolean;
        expect([0, 1, 2].map(h => two('x', h))).toEqual([true, true, false]);
        expect(parseTrustProxy('loopback, uniquelocal')).toEqual(['loopback', 'uniquelocal']);
    });
});

describe('the address the API sees behind the compose proxies', () => {
    const composeValue = /^\s*TRUST_PROXY:\s*"([^"]+)"/m.exec(readFileSync(join(ROOT, 'docker-compose.prod.yml'), 'utf8'))?.[1];
    const trust = parseTrustProxy(composeValue);

    it('docker-compose.prod.yml does not trust every hop', () => {
        expect(composeValue).toBeTruthy();
        expect(trust).not.toBe(true);
    });

    it('a forged X-Forwarded-For does not change the address (nginx peer, Caddy-set client)', async () => {
        const real = '203.0.113.9';
        // What nginx sends the API: the address Caddy saw, alone. The peer is nginx's private address.
        expect(await seenIp(trust, '172.18.0.5', real)).toBe(real);
        // A client's own list in front of the real address (what the old append would pass on)
        expect(await seenIp(trust, '172.18.0.5', `6.6.6.6, ${real}`)).toBe(real);
        expect(await seenIp(trust, '172.18.0.5', `10.0.0.1, 127.0.0.1, ${real}, 172.18.0.4`)).toBe(real);
        // Through the mcp service, which appends the address it saw
        expect(await seenIp(trust, '172.18.0.9', `6.6.6.6, ${real}, 172.18.0.5`)).toBe(real);
        // Same with `true`: this is what the old setting did
        expect(await seenIp(true, '172.18.0.5', `6.6.6.6, ${real}`)).toBe('6.6.6.6');
    });

    it('a hop count trusts that many hops from the socket (Fastify 5 would trust nobody for a bare number)', async () => {
        const one = parseTrustProxy('1');
        expect(await seenIp(one, '172.18.0.5', '6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
        expect(await seenIp(one, '198.51.100.20', '6.6.6.6')).toBe('6.6.6.6');
        const two = parseTrustProxy('2');
        expect(await seenIp(two, '172.18.0.5', '6.6.6.6, 203.0.113.9, 172.18.0.4')).toBe('203.0.113.9');
    });

    it('a peer that is not a private proxy cannot set the address at all', async () => {
        expect(await seenIp(trust, '198.51.100.20', '6.6.6.6')).toBe('198.51.100.20');
        expect(await seenIp(trust, '172.18.0.5')).toBe('172.18.0.5');
    });
});

describe('agora-ui/nginx.conf client address', () => {
    const conf = readFileSync(join(ROOT, 'agora-ui', 'nginx.conf'), 'utf8').replace(/^\s*#.*$/gm, '');

    it('never appends to a client-supplied X-Forwarded-For', () => {
        expect(conf).not.toContain('$proxy_add_x_forwarded_for');
        const sets = conf.match(/proxy_set_header X-Forwarded-For [^;]+;/g) ?? [];
        expect(sets.length).toBeGreaterThan(0);
        for (const s of sets) expect(s).toBe('proxy_set_header X-Forwarded-For $remote_addr;');
    });

    it('believes X-Forwarded-For only from private peers, one entry deep', () => {
        expect(conf).toContain('real_ip_header X-Forwarded-For;');
        expect(conf).toContain('real_ip_recursive off;');
        const from = [...conf.matchAll(/set_real_ip_from ([^;]+);/g)].map(m => m[1]);
        expect(from.length).toBeGreaterThan(0);
        for (const f of from) expect(f).toMatch(/^(127\.|10\.|172\.16\.|192\.168\.|::1$|fc00::)/);
    });
});
