import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { childEnv, opencodeConfig, opencodeModel, repoFreePath } from './adapters.js';
import { inBox } from './box.js';
import { opencodeProvider } from './terms.js';
import type { LiveAdapter, LiveContext, LiveMessage, LiveSignal, LiveStart } from './live-adapters.js';

/**
 * opencode in live terminal mode (docs/planning/live-harnesses.md; checked against opencode 1.18.34
 * in a container on 2026-12-05).
 *
 * `opencode` started in a terminal is its terminal UI AND an HTTP server; `--port` fixes the
 * server's port on 127.0.0.1 and OPENCODE_SERVER_PASSWORD puts HTTP basic auth on it. This host is
 * a second client of that server:
 *
 *  - a chat message is posted to `POST /session/<id>/prompt_async`. It shows in the terminal UI as a
 *    user turn. Nothing is typed into the terminal;
 *  - state comes from the server-sent events on `GET /event`: a user message (a turn began), the
 *    session going busy or idle, a permission being asked for;
 *  - every assistant message carries its token counts, which are reported as the turn's usage.
 *
 * The terminal UI does not make a session until its first prompt, so at the first start the host
 * makes one (`POST /session`) and shows it (`POST /tui/select-session`); its id (`ses_...`) is kept
 * in the session's folder and later starts open it with `--session`. The id is opencode's own: the
 * conversation id the server holds is not used.
 *
 * Only an OpenRouter key, as in a per-wake run (terms.ts): the same switches (no project config,
 * no plugins, no sharing, no update check), the same permission config, and the Agora MCP server
 * for the agent's own tools. That MCP server delivers nothing here: delivery is this host's.
 */

export const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]{8,64}$/;
/** How long the server may take to answer after the terminal started */
const READY_MS = 20_000;
const READY_STEP_MS = 300;
const REQUEST_MS = 10_000;

export interface OpencodeLiveOptions {
    /** Tests: a free port on 127.0.0.1 */
    freePort?: () => Promise<number>;
    fetch?: typeof fetch;
    readyMs?: number;
}

async function freePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const s = createServer();
        s.unref();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const a = s.address();
            const port = typeof a === 'object' && a ? a.port : 0;
            s.close(() => (port ? resolve(port) : reject(new Error('no_free_port'))));
        });
    });
}

/** The config a live opencode gets: the per-wake one, plus the Agora MCP server (which an ACP run is given per session). */
export function opencodeLiveConfig(model: string, provider: string, boxed: boolean, mcp: { command: string[]; environment: Record<string, string> }): string {
    return JSON.stringify({ ...JSON.parse(opencodeConfig(model, provider, boxed)), mcp: { agora: { type: 'local', command: mcp.command, environment: mcp.environment, enabled: true } } });
}

/**
 * The Agora message id in the header line the server writes at the top of a message it hands over
 * (`[Agora message <id> from ...`, src/lib/boxes/live-hub.ts hostDeliveryText); null for any other text.
 */
export function agoraMessageId(text: string): string | null {
    const m = /^\[Agora message ([0-9A-HJKMNP-TV-Z]{26}) from /.exec(text.slice(0, 200));
    return m ? m[1] : null;
}

/** Tokens of one assistant message, in the price table's terms (src/lib/model-prices.ts `TokenUsage`). */
export function opencodeUsage(info: any): { tokens: number; inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteTokens: number } {
    const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
    const t = info?.tokens ?? {};
    const inputTokens = n(t.input), cachedInputTokens = n(t.cache?.read), cacheWriteTokens = n(t.cache?.write);
    // Thinking is output the model produced
    const outputTokens = n(t.output) + n(t.reasoning);
    return { tokens: inputTokens + outputTokens + cachedInputTokens + cacheWriteTokens, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens };
}

/**
 * One start's connection to the CLI's server. Events of other sessions on the same server (there
 * are none unless the owner makes one in the terminal) are ignored.
 */
export class OpencodeLink {
    private stopped = false;
    private abort = new AbortController();
    private sessionId: string | null;
    /** Agora messages handed to the CLI and not yet seen as a user turn (by the id in their header line) */
    private sent = new Set<string>();
    /** A user message the server announced whose text has not arrived yet: whose it is, is decided by that text */
    private undecided: string | null = null;
    private seenUser = new Set<string>();
    /** Tokens already reported, per assistant message */
    private reported = new Map<string, number>();
    private busy = false;

    constructor(private o: { base: string; auth: string; sessionFile: string; sessionId: string | null; title: string; fetch: typeof fetch; readyMs: number; log(code: string): void }) {
        this.sessionId = o.sessionId;
    }

    private async call(method: string, path: string, body?: unknown): Promise<Response> {
        const timeout = AbortSignal.timeout(REQUEST_MS);
        return this.o.fetch(`${this.o.base}${path}`, { method, signal: AbortSignal.any([timeout, this.abort.signal]),
            headers: { authorization: this.o.auth, ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    }

    /** Wait for the server, make or find the session, then follow its events until stopped. */
    async run(on: (s: LiveSignal) => void, alive: () => boolean): Promise<void> {
        const deadline = Date.now() + this.o.readyMs;
        for (;;) {
            if (this.stopped || !alive()) return;
            try { if ((await this.call('GET', '/session/status')).ok) break; } catch { /* not up yet */ }
            // No answer in time: the terminal is probably showing something (no model, no key). The manager's start-up watchdog says so.
            if (Date.now() > deadline) { this.o.log('live_opencode_no_server'); return; }
            await new Promise(r => setTimeout(r, READY_STEP_MS));
        }
        try { await this.ensureSession(); } catch { this.o.log('live_opencode_no_session'); return; }
        let announced = false;
        while (!this.stopped && alive()) {
            try {
                const res = await this.o.fetch(`${this.o.base}/event`, { headers: { authorization: this.o.auth, accept: 'text/event-stream' }, signal: this.abort.signal });
                if (!res.ok || !res.body) throw new Error('event_stream_refused');
                if (!announced) { announced = true; on({ kind: 'started' }); }
                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buf = '';
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    buf += decoder.decode(value, { stream: true });
                    if (buf.length > 8 * 1024 * 1024) throw new Error('event_too_large');
                    let nl: number;
                    while ((nl = buf.indexOf('\n')) >= 0) {
                        const line = buf.slice(0, nl).replace(/\r$/, ''); buf = buf.slice(nl + 1);
                        if (!line.startsWith('data:')) continue;
                        let event: any;
                        try { event = JSON.parse(line.slice(5)); } catch { continue; }
                        for (const s of this.signals(event)) on(s);
                    }
                }
            } catch { /* the stream ended or the CLI is going down */ }
            if (this.stopped || !alive()) return;
            await new Promise(r => setTimeout(r, 1000));
        }
    }

    private async ensureSession(): Promise<void> {
        if (this.sessionId) {
            // Started with --session: it is on the screen already. Gone (state wiped)? Then a new one is made below.
            const got = await this.call('GET', `/session/${this.sessionId}`);
            if (got.ok) return;
            this.sessionId = null;
        }
        const made = await this.call('POST', '/session', { title: this.o.title });
        const id = made.ok ? (await made.json() as { id?: unknown })?.id : null;
        if (typeof id !== 'string' || !OPENCODE_SESSION_ID.test(id)) throw new Error('no_session');
        this.sessionId = id;
        await writeFile(this.o.sessionFile, id, { mode: 0o600 });
        // The terminal UI shows it, so what is delivered to it is on the screen
        await this.call('POST', '/tui/select-session', { sessionID: id });
    }

    /** One server event as signals. Exported through the class for the tests. */
    signals(event: any): LiveSignal[] {
        const p = event?.properties;
        if (!p || !this.sessionId) return [];
        const sid = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID;
        if (sid !== this.sessionId) return [];
        switch (event.type) {
            case 'message.updated': {
                const info = p.info;
                if (!info || typeof info.id !== 'string') return [];
                if (info.role === 'user') {
                    if (this.seenUser.has(info.id)) return [];
                    this.seenUser.add(info.id);
                    if (this.seenUser.size > 500) this.seenUser.delete(this.seenUser.values().next().value!);
                    // Whose prompt it is, is read from its text (the next event): an earlier one still waiting for its text was typed
                    const earlier = this.settle();
                    this.undecided = info.id;
                    return earlier;
                }
                if (info.role === 'assistant') {
                    const u = opencodeUsage(info);
                    const before = this.reported.get(info.id) ?? 0;
                    if (u.tokens <= before) return [];
                    this.reported.set(info.id, u.tokens);
                    if (this.reported.size > 500) this.reported.delete(this.reported.keys().next().value!);
                    // An update of a message already reported: only the growth of its total is new, and its split is not known
                    if (before > 0) return [{ kind: 'usage', tokens: u.tokens - before, reportId: `${info.id}:${u.tokens}`.slice(0, 100) }];
                    const model = typeof info.providerID === 'string' && typeof info.modelID === 'string' ? `${info.providerID}/${info.modelID}`
                        : typeof info.model?.providerID === 'string' && typeof info.model?.modelID === 'string' ? `${info.model.providerID}/${info.model.modelID}` : undefined;
                    // Only a finished message is reported with its split (its counts are final)
                    if (!info.time?.completed) { this.reported.delete(info.id); return []; }
                    return [{ kind: 'usage', ...u, reportId: String(info.id).slice(0, 100), ...(model && /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,99}$/.test(model) ? { model } : {}) }];
                }
                return [];
            }
            case 'message.part.updated': {
                const part = p.part;
                if (!part || !this.undecided || part.messageID !== this.undecided || part.type !== 'text' || typeof part.text !== 'string') return [];
                this.undecided = null;
                // A message this host handed over carries its Agora id in the header line the server wrote, and counts only if the
                // host really sent that id and has not seen it taken yet. Anything else is what the owner typed: no receipt for it.
                const id = agoraMessageId(part.text);
                const messageId = id && this.sent.has(id) ? id : null;
                if (messageId) this.sent.delete(messageId);
                return [{ kind: 'prompt', messageId }];
            }
            case 'session.status':
                if (p.status?.type === 'busy' || p.status?.type === 'retry') { const was = this.busy; this.busy = true; return [...this.settle(), ...(was ? [] : [{ kind: 'activity' } as const])]; }
                return [];
            case 'permission.asked': return [...this.settle(), { kind: 'waiting' }];
            case 'permission.replied': return [{ kind: 'activity' }];
            case 'session.idle': this.busy = false; return [...this.settle(), { kind: 'idle' }];
            default: return [];
        }
    }

    /** A user message whose text never came (no text part): a turn nobody handed over. */
    private settle(): LiveSignal[] {
        if (!this.undecided) return [];
        this.undecided = null;
        return [{ kind: 'prompt', messageId: null }];
    }

    /**
     * Hand one message to the CLI. False only when the CLI refused it (an HTTP error status): it did not take it, and
     * may be given it again. When the answer is lost (a timeout, a dropped connection) the message may have arrived:
     * it stays "sent", and the event stream says whether the CLI took it. The receipt never rests on this call.
     */
    async deliver(message: LiveMessage): Promise<boolean> {
        if (this.stopped || !this.sessionId) return false;
        this.sent.add(message.messageId);
        if (this.sent.size > 200) this.sent.delete(this.sent.values().next().value!);
        try {
            const res = await this.call('POST', `/session/${this.sessionId}/prompt_async`, { parts: [{ type: 'text', text: message.text }] });
            if (res.ok) return true;
            this.sent.delete(message.messageId);
            this.o.log(`live_opencode_refused ${res.status}`);
            return false;
        } catch {
            this.o.log('live_opencode_no_answer');
            return true;
        }
    }

    /** Stop the turn in flight (the server's own abort). */
    async interrupt(): Promise<boolean> {
        if (this.stopped || !this.sessionId) return false;
        try { return (await this.call('POST', `/session/${this.sessionId}/abort`)).ok; } catch { return false; }
    }

    stop(): void { this.stopped = true; this.abort.abort(); }
}

export function makeOpencodeLive(o: OpencodeLiveOptions = {}): LiveAdapter {
    return {
        label: 'opencode',
        delivery: 'host',
        tokensMeasured: true,
        // opencode names its sessions itself (`ses_...`, kept in the session's folder): the server's id is not used
        conversationId: () => null,
        async prepare(ctx: LiveContext): Promise<LiveStart> {
            const { config, local, spec } = ctx;
            const provider = opencodeProvider(local.apiKeyEnv)?.provider ?? null;
            if (local.auth !== 'api_key' || !provider) throw new Error('live_opencode_needs_api_key');
            if (!spec.model) throw new Error('opencode_model_required');
            if (inBox() && /:online$/i.test(spec.model)) throw new Error('box_model_not_allowed');
            const model = opencodeModel(spec.model, provider);
            const port = await (o.freePort ?? freePort)();
            const password = randomBytes(24).toString('hex');
            const sessionFile = join(ctx.dir, 'opencode-session');
            const stored = (await readFile(sessionFile, 'utf8').catch(() => '')).trim();
            const sessionId = OPENCODE_SESSION_ID.test(stored) ? stored : null;
            const env: NodeJS.ProcessEnv = { ...childEnv(local), TERM: 'xterm-256color', COLORTERM: 'truecolor',
                OPENCODE_SERVER_PASSWORD: password,
                OPENCODE_CONFIG_CONTENT: opencodeLiveConfig(model, provider, inBox(), {
                    command: [config.mcp.executable, config.mcp.entrypoint, '--no-presence'],
                    environment: { AGORA_INSTANCE: config.instance, AGORA_BOT_TOKEN: ctx.token, AGORA_DEFAULT_CHANNEL: spec.channelId, AGORA_HOOKS: 'off', AGORA_STOP_HOOK: 'off' },
                }) };
            await repoFreePath(env, [ctx.cwd, local.workdir]);
            const command = [local.executable, '--port', String(port), '--hostname', '127.0.0.1', '--model', model, ...(sessionId ? ['--session', sessionId] : [])];
            const link = new OpencodeLink({ base: `http://127.0.0.1:${port}`, auth: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, sessionFile, sessionId,
                title: `Agora #${spec.channelName || spec.channelId}`, fetch: o.fetch ?? fetch, readyMs: o.readyMs ?? READY_MS,
                // (codes only: never the password, a URL or anything the CLI sent)
                log: ctx.log ?? (() => {}) });
            return {
                plan: { command, env, cwd: ctx.cwd, branchCwd: ctx.cwd },
                watch(on, alive) { void link.run(on, alive).catch(() => {}); },
                deliver: message => link.deliver(message),
                interrupt: () => link.interrupt(),
                cleanup: () => link.stop(),
            };
        },
    };
}

export const opencodeLive = makeOpencodeLive();
