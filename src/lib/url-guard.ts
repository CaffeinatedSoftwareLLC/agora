import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

/**
 * SSRF guard for admin-supplied provider base URLs. The server fetches these, so
 * without a check a server admin could point Agora at internal services
 * (Postgres, Redis, MinIO, cloud metadata). Private targets are allowed only when
 * the instance setting `ai.allow_private_base_urls` is on (e.g. local Ollama).
 *
 * Note: this check alone leaves a DNS-rebinding gap (fetch resolves the name again).
 * Requests go through guardedFetch (guarded-fetch.ts), which resolves once, applies
 * isPrivateAddress to every address and connects only to those addresses.
 */

const PRIVATE = new BlockList();
for (const [ip, bits] of [
    ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
    ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
    ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
    ['224.0.0.0', 3],
] as const) PRIVATE.addSubnet(ip, bits, 'ipv4');

// Permit only global IPv6 unicast (2000::/3), excluding special-purpose ranges inside it.
// This rejects ::/128, ::1/128, ::ffff:0:0/96, 64:ff9b::/96, fc00::/7, fe80::/10, ff00::/8, etc.
const GLOBAL_V6 = new BlockList();
GLOBAL_V6.addSubnet('2000::', 3, 'ipv6');
PRIVATE.addSubnet('2001::', 23, 'ipv6');
PRIVATE.addSubnet('2002::', 16, 'ipv6');
PRIVATE.addSubnet('2001:db8::', 32, 'ipv6');
PRIVATE.addSubnet('3fff::', 20, 'ipv6');

export function isPrivateAddress(address: string): boolean {
    const family = isIP(address);
    if (family === 4) return PRIVATE.check(address, 'ipv4');
    if (family === 6) {
        const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
        if (mapped) return PRIVATE.check(mapped[1], 'ipv4');
        return !GLOBAL_V6.check(address, 'ipv6') || PRIVATE.check(address, 'ipv6');
    }
    return true; // not an IP: treat as unsafe
}

export type BaseUrlCheck = { ok: true; url: string } | { ok: false; error: string };

export async function checkBaseUrl(
    raw: string,
    opts: { allowPrivate: boolean; resolve?: (host: string) => Promise<string[]> },
): Promise<BaseUrlCheck> {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        return { ok: false, error: 'base_url is not a valid URL' };
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        return { ok: false, error: 'base_url must use http or https' };
    }
    if (url.username || url.password) {
        return { ok: false, error: 'base_url must not contain credentials' };
    }
    // url.search and url.hash are empty for a bare "?" or "#", so look at the raw text too
    if (url.search || url.hash || /[?#]/.test(raw)) {
        return { ok: false, error: 'base_url must not contain query parameters or fragments' };
    }
    if (opts.allowPrivate) return { ok: true, url: url.toString() };

    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: string[];
    try {
        addresses = isIP(host)
            ? [host]
            : await (opts.resolve ?? defaultResolve)(host);
    } catch {
        return { ok: false, error: `base_url host "${host}" could not be resolved` };
    }
    if (addresses.length === 0 || addresses.some(isPrivateAddress)) {
        return {
            ok: false,
            error: 'base_url points to a private or local network address. An instance admin can allow this '
                + 'in Settings → Models and assistant ("Allow private network base URLs"), e.g. for a local Ollama server.',
        };
    }
    return { ok: true, url: url.toString() };
}

async function defaultResolve(host: string): Promise<string[]> {
    const results = await lookup(host, { all: true, verbatim: true });
    return results.map(r => r.address);
}
