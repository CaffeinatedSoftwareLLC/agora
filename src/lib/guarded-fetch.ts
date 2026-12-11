import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { pipeline, Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { isPrivateAddress } from './url-guard';

/**
 * A fetch for URLs an admin controls (provider base URLs). `checkBaseUrl()` alone leaves a
 * DNS-rebinding gap: fetch() resolves the name again, so a name that was public at check
 * time can answer with an internal address at connect time. This resolves the name ONCE,
 * checks every resolved address with the url-guard rules, and connects only to those
 * addresses (the socket's lookup is pinned; TLS and Host still use the original name).
 *
 * Redirects are never followed: `redirect` must be 'manual' (the 3xx comes back to the
 * caller, who refuses it) or 'error' (a 3xx throws). Following one would need a new check
 * per hop, and the callers never want one.
 */

export interface GuardOptions {
    /** The instance setting `ai.allow_private_base_urls` (e.g. a local Ollama). Default: refuse private. */
    allowPrivate?: boolean;
}

export type GuardResolver = (host: string) => Promise<string[]>;

const defaultResolver: GuardResolver = async host =>
    (await lookup(host, { all: true, verbatim: true })).map(r => r.address);

/**
 * A lookup() for http(s).request that returns only the already-checked addresses and never
 * asks DNS. Shared with the terms watcher (terms-fetch.ts).
 */
export function pinnedLookup(addresses: string[]) {
    return ((_host: string, opts: { all?: boolean }, cb: Function) => {
        const list = addresses.map(address => ({ address, family: isIP(address) }));
        return opts?.all ? cb(null, list) : cb(null, list[0].address, list[0].family);
    }) as any;
}

let resolver: GuardResolver = defaultResolver;
let override: typeof fetch | null = null;

/** Tests only (ignored outside vitest): swap the DNS resolver, or the whole transport. */
export function setGuardedFetchForTests(opts: { resolver?: GuardResolver | null; transport?: typeof fetch | null }): void {
    if (!process.env.VITEST) throw new Error('setGuardedFetchForTests is for tests only');
    if (opts.resolver !== undefined) resolver = opts.resolver ?? defaultResolver;
    if (opts.transport !== undefined) override = opts.transport;
}

export async function guardedFetch(guard: GuardOptions, input: string | URL, init: RequestInit = {}): Promise<Response> {
    if (override) return override(input, init);
    if (init.redirect !== 'manual' && init.redirect !== 'error') throw new Error('guardedFetch needs redirect: "manual" or "error"');

    // Like fetch: an aborted signal rejects with its own reason (TimeoutError / AbortError)
    init.signal?.throwIfAborted();
    const url = new URL(typeof input === 'string' ? input : input.href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('Only http and https URLs are allowed');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const addresses = isIP(host) ? [host] : await resolver(host);
    if (addresses.length === 0) throw new Error(`Host "${host}" did not resolve`);
    if (!guard.allowPrivate && addresses.some(isPrivateAddress)) {
        throw new Error('Request blocked: the host resolves to a private or local network address');
    }

    // Serialise the body (JSON, FormData, bytes) the way fetch would, so headers like the
    // multipart boundary and Content-Length come out right.
    const req = new Request(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal, redirect: 'manual', duplex: 'half' } as RequestInit);
    const payload = req.method === 'GET' || req.method === 'HEAD' ? null : Buffer.from(await req.arrayBuffer());
    const headers: Record<string, string> = Object.fromEntries(req.headers);
    if (!headers['accept-encoding']) headers['accept-encoding'] = 'identity';
    if (payload) headers['content-length'] = String(payload.length);

    return new Promise<Response>((accept, reject) => {
        const send = url.protocol === 'https:' ? httpsRequest : httpRequest;
        const out = send(url, {
            method: req.method, headers, agent: false, signal: init.signal ?? undefined,
            lookup: pinnedLookup(addresses),
        }, res => {
          try {
            const status = res.statusCode ?? 0;
            if (status >= 300 && status < 400 && init.redirect === 'error') {
                res.destroy();
                return reject(new TypeError('fetch failed', { cause: new Error('unexpected redirect') }));
            }
            const outHeaders = new Headers();
            for (const [k, v] of Object.entries(res.headers)) {
                for (const one of Array.isArray(v) ? v : [v]) if (one !== undefined) outHeaders.append(k, one);
            }
            let body: Readable = res;
            const enc = (res.headers['content-encoding'] ?? '').trim().toLowerCase();
            const z = enc === 'gzip' || enc === 'x-gzip' ? createGunzip() : enc === 'deflate' ? createInflate() : enc === 'br' ? createBrotliDecompress() : null;
            if (z) {
                body = pipeline(res, z, () => {}) as unknown as Readable;
                outHeaders.delete('content-encoding'); outHeaders.delete('content-length');
            }
            const noBody = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
            if (noBody) body.destroy();
            accept(new Response(noBody ? null : webStream(body, init.signal), { status, statusText: res.statusMessage, headers: outHeaders }));
          } catch (err) {
            // e.g. a status the Response constructor refuses (600, 1xx): reject instead of throwing out of the callback
            res.destroy();
            reject(new TypeError('fetch failed', { cause: err }));
          }
        });
        out.on('error', err => reject(init.signal?.aborted ? init.signal.reason : new TypeError('fetch failed', { cause: err })));
        out.end(payload ?? undefined);
    });
}

/** A web stream over a node stream that errors with the signal's reason when the signal aborted (as fetch's body does). */
function webStream(body: Readable, signal?: AbortSignal | null): ReadableStream {
    const it = body[Symbol.asyncIterator]();
    return new ReadableStream({
        async pull(controller) {
            try {
                const r = await it.next();
                if (r.done) controller.close(); else controller.enqueue(r.value);
            } catch (err) {
                controller.error(signal?.aborted ? signal.reason : err);
            }
        },
        cancel() { body.destroy(); },
    });
}
