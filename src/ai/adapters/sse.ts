import { guardedFetch } from '../../lib/guarded-fetch';

/**
 * Iterate the JSON payloads of a Server-Sent Events response (`data: {...}` lines).
 * Skips `[DONE]` sentinels and unparseable lines.
 */
export async function* sseJson(res: Response): AsyncGenerator<any> {
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop()!;

        for (const line of lines) {
            if (!line.startsWith('data: ')) continue;
            const data = line.slice(6).trim();
            if (data === '[DONE]') continue;
            try {
                yield JSON.parse(data);
            } catch { /* skip unparseable lines */ }
        }
    }
}

/** Resolve a request URL against an adapter's base URL, tolerating trailing slashes. */
export function joinUrl(base: string, path: string): string {
    return `${base.replace(/\/+$/, '')}${path}`;
}

/**
 * Human-readable provider error: "<Provider> API <status>: <message>". Only a JSON body
 * with a recognisable error field (`error.message`, `message`, `error`: Anthropic, OpenAI
 * and Gemini all use one) is quoted, capped. Anything else (an HTML page, a plain-text
 * banner, JSON with no such field) is not echoed: the base URL is admin-set and can point
 * at an internal service, and its reply would come back to whoever sees this text (channel
 * members, the admin's provider test). Keys are removed from the text by `guardAdapter`,
 * which wraps every registered adapter.
 */
export async function apiError(provider: string, res: Response): Promise<string> {
    const text = await res.text().catch(() => '');
    let message = '';
    try {
        const body = JSON.parse(text);
        const candidate = body?.error?.message ?? body?.message ?? (typeof body?.error === 'string' ? body.error : undefined);
        if (typeof candidate === 'string') message = candidate;
    } catch { /* not JSON */ }
    message = message.replace(/\s+/g, ' ').trim();
    if (message.length > 300) message = `${message.slice(0, 300)}…`;
    return `${provider} API ${res.status}${message ? `: ${message}` : ' (response body not shown)'}`;
}

/**
 * Every provider fetch passes `redirect: 'manual'`: a base URL is checked once (url-guard)
 * and following a redirect would skip that check and carry the key along. A 3xx is an error.
 */
export function redirectError(res: Response, what: string): string | null {
    if (res.status < 300 || res.status >= 400) return null;
    res.body?.cancel().catch(() => {});
    return `${what} redirected (HTTP ${res.status}); redirects are not followed`;
}

export function refuseRedirect(res: Response, what: string): void {
    const error = redirectError(res, what);
    if (error) throw new Error(error);
}

/** Network failure → readable message (Node's fetch reports "fetch failed" with the cause attached). */
export function networkError(err: unknown): string {
    if (!(err instanceof Error)) return String(err);
    const cause = (err as Error & { cause?: { code?: string; message?: string } }).cause;
    const detail = cause?.code ?? cause?.message;
    return detail && !err.message.includes(detail) ? `${err.message} (${detail})` : err.message;
}

/** Runs one network step (a request, or reading its body), turning a failure into a readable error. */
export async function orNetworkError<T>(step: () => Promise<T>): Promise<T> {
    try {
        return await step();
    } catch (err) {
        throw new Error(networkError(err));
    }
}

/** guardedFetch, with network failures worded by `networkError`. */
export function providerFetch(...args: Parameters<typeof guardedFetch>): Promise<Response> {
    return orNetworkError(() => guardedFetch(...args));
}

const PROVIDER_TEST_TIMEOUT_MS = 15_000;

/** A connection test has its own deadline, including reading an error response body. */
export async function testConnectionWithTimeout(run: (signal: AbortSignal) => Promise<{ ok: boolean; error?: string }>) {
    const signal = AbortSignal.timeout(PROVIDER_TEST_TIMEOUT_MS);
    const timedOut = () => ({ ok: false, error: 'timed out after 15 s' });
    try {
        const result = await run(signal);
        return signal.aborted ? timedOut() : result;
    } catch (err) {
        return signal.aborted ? timedOut() : { ok: false, error: networkError(err) };
    }
}
