import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The proxy layer sends the framing, nosniff and referrer headers (nginx, the one point every
 * way of reaching the web UI passes through) and HSTS (Caddy, which is https only). A location
 * with its own add_header drops the inherited ones, so each must repeat the block.
 */
const root = join(__dirname, '..', '..');
const nginx = readFileSync(join(root, 'agora-ui', 'nginx.conf'), 'utf-8');
const caddy = readFileSync(join(root, 'Caddyfile'), 'utf-8');

const REQUIRED = [
    /add_header\s+Content-Security-Policy\s+"frame-ancestors 'none'"\s+always;/,
    /add_header\s+X-Frame-Options\s+"DENY"\s+always;/,
    /add_header\s+X-Content-Type-Options\s+"nosniff"\s+always;/,
    /add_header\s+Referrer-Policy\s+"strict-origin-when-cross-origin"\s+always;/,
];

function stripComments(s: string): string {
    return s.split('\n').filter(l => !l.trim().startsWith('#')).join('\n');
}

// The server block's own directives (nested location bodies removed) and each location body.
function parse(conf: string) {
    const text = stripComments(conf);
    const serverStart = text.indexOf('server {');
    const locations: { header: string; body: string }[] = [];
    let serverOwn = '';
    let i = text.indexOf('{', serverStart) + 1;
    let last = i;
    while (i < text.length) {
        const rest = text.slice(i);
        const m = /\blocation\s+([^{]+)\{/.exec(rest);
        if (!m) break;
        serverOwn += text.slice(last, i + m.index);
        const open = i + m.index + m[0].length - 1;
        let depth = 0, j = open;
        for (; j < text.length; j++) {
            if (text[j] === '{') depth++;
            else if (text[j] === '}' && --depth === 0) break;
        }
        locations.push({ header: m[1].trim(), body: text.slice(open + 1, j) });
        i = last = j + 1;
    }
    serverOwn += text.slice(last);
    return { serverOwn, locations };
}

describe('security headers at the proxy layer', () => {
    const { serverOwn, locations } = parse(nginx);

    it('nginx sets framing, nosniff and referrer headers on the server with always', () => {
        for (const re of REQUIRED) expect(serverOwn).toMatch(re);
    });

    it('every nginx location with its own add_header repeats the block', () => {
        const own = locations.filter(l => /\badd_header\b/.test(l.body));
        expect(own.length).toBeGreaterThan(0);
        for (const l of own) for (const re of REQUIRED) expect(l.body, l.header).toMatch(re);
    });

    it('sets no other CSP directive (a wider policy needs browser testing)', () => {
        const csp = [...nginx.matchAll(/add_header\s+Content-Security-Policy\s+"([^"]*)"/g)].map(m => m[1]);
        expect(csp.length).toBeGreaterThan(0);
        for (const v of csp) expect(v).toBe("frame-ancestors 'none'");
    });

    it('nginx does not send HSTS (it also answers plain http)', () => {
        expect(stripComments(nginx)).not.toMatch(/Strict-Transport-Security/i);
    });

    it('Caddy sends HSTS on its https site, without includeSubDomains or preload', () => {
        const c = stripComments(caddy);
        expect(c).toMatch(/header\s+@public\s+Strict-Transport-Security\s+"max-age=31536000"/);
        // HSTS covers a host on every port: on localhost it would force https on other local servers
        expect(c).toMatch(/@public\s+not\s+host\s+localhost\s+127\.0\.0\.1\s+::1/);
        expect(c).not.toMatch(/header\s+Strict-Transport-Security/);
        expect(c).not.toMatch(/includeSubDomains|preload/i);
    });
});
