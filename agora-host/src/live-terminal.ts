import { createServer, type Server as NetServer } from 'node:net';
import { chmod, mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { io, type Socket } from 'socket.io-client';
import type { Config, LocalProfile } from './config.js';
import { inBox } from './box.js';
import { liveAdapterFor, type LaunchPlan, type LiveAdapter, type LiveContext, type LiveSignal, type LiveSpec, type LiveStart } from './live-adapters.js';
import { ensureWorkspace, git } from './workspaces.js';
import { makeHelperPty, PTY_HELPER, type PtyChild, type SpawnPty } from './box-shell.js';

/**
 * Live terminals, box side (docs/planning/live-terminals.md). For an agent in "Live terminal" mode the
 * server names the sessions that should run; this module keeps one interactive CLI per session
 * running in a pseudo-terminal. What differs between harnesses (the command, how a chat message gets in,
 * how the CLI reports its state) is in live-adapters.ts; the rest of this comment describes Claude Code,
 * the first of them. The CLI runs as the AGENT's Unix user (the user this host already runs as), and this module relays
 * its screen to the server's live hub over its own socket.
 *
 * Who owns the pty, and why: this process (the agent's agora-host, uid 1000). Not the owner's terminal
 * relay: that is another user's process and holds a credential the agent must not be able to read, and
 * the agent's screen may show the agent's own secrets, which would then sit in the operator side's
 * memory. The socket here authenticates with the host token the agent's host already holds (the same
 * boundary as every wake), through the box's edge. The screen's ring buffer lives in this process's
 * memory only.
 *
 * The CLI runs as `claude --dangerously-load-development-channels server:agora` with the Agora MCP in
 * channel mode, so chat messages reach it as Channel pushes. Nothing here ever types a chat message into
 * the terminal: the only bytes written to the pty are the owner's keystrokes from the live hub (and one
 * Escape when a turn passes its run-time limit).
 *
 * Signals (no screen scraping): Claude Code hooks (SessionStart, UserPromptSubmit, PreToolUse,
 * Notification, Stop) call box/agora-live-hook, which hands the event to a Unix socket this process owns.
 * "Waiting on you" is a permission/dialog Notification, or no SessionStart within STARTUP_MS (a startup
 * dialog such as the development-channel warning is showing); the owner answers it in the terminal.
 *
 * Whether the Channel really carries is reported too, because agora-mcp cannot know: it writes a push
 * to the CLI and a CLI that refused the Channel drops it in silence. `live:receipt` goes out when the
 * CLI took a pushed message (UserPromptSubmit names it), and also, without an id, when a tool call arrives
 * with no prompt before it (a turn nothing was typed for; a bare Stop is not such a sign). The one exception to "no screen scraping":
 * the CLI's own refusal line at start-up ("Channels are not currently available", the development-
 * channels flag "ignored") is looked for in the first screens of each start (until the first prompt, a few
 * seconds after SessionStart, or 64 KiB, whichever comes first), and reported as the note
 * `channel_refused`. Agora then stops pushing and says so (src/lib/boxes/live-hub.ts).
 */

export { HOOK_COMMAND, HOOK_EVENTS, REFUSAL_SCAN_AFTER_START_MS, REFUSAL_SCAN_BYTES, channelMessageId, channelRefused, hookSettings, liveChildEnv, trustFolder,
    LIVE_ADAPTERS, liveAdapterFor } from './live-adapters.js';
export type { LaunchPlan, LiveAdapter, LiveContext, LiveMessage, LiveSignal, LiveSpec, LiveStart } from './live-adapters.js';
import { REFUSAL_SCAN_AFTER_START_MS, REFUSAL_SCAN_BYTES } from './live-adapters.js';

export const LIVE_PROTOCOL = 1;
export const RING_BYTES = 256 * 1024;
/** No SessionStart hook this long after the CLI started: it is showing a dialog (or is stuck) */
export const STARTUP_MS = 25_000;
/** `delivery: 'host'`: a message handed to the CLI and not seen as a turn is handed over again only after this long */
export const DELIVER_RETRY_MS = 60_000;
const RESTART_BACKOFF = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];
/** A conversation id as any CLI may name one; which form a CLI takes is its adapter's business (LiveAdapter.conversationId) */
const CONVERSATION = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export type LiveStateName = 'starting' | 'idle' | 'working' | 'waiting' | 'restarting' | 'stopped';

/** What the manager needs of the socket to Agora */
export interface LiveTransport {
    emit(event: string, payload: unknown): void;
    on(event: string, handler: (payload: any) => void): void;
    readonly connected: boolean;
}

/** A ring of the newest bytes of the screen */
class Ring {
    private chunks: Buffer[] = [];
    private size = 0;
    push(d: Buffer) {
        this.chunks.push(d); this.size += d.length;
        while (this.chunks.length > 1 && this.size - this.chunks[0].length >= RING_BYTES) this.size -= this.chunks.shift()!.length;
        if (this.size > RING_BYTES) { const c = this.chunks[0]; const cut = this.size - RING_BYTES; this.chunks[0] = c.subarray(cut); this.size -= cut; }
    }
    snapshot() { return Buffer.concat(this.chunks); }
}

export interface LiveOptions {
    config: Config;
    spawnPty?: SpawnPty;
    /** A worktree for the session, and its branch */
    workspace?: (local: LocalProfile, spec: LiveSpec) => Promise<{ cwd: string; branch: string }>;
    /** Branch and commit of a worktree, read from git (never from the CLI) */
    readHead?: (cwd: string) => Promise<{ branch: string | null; sha: string | null }>;
    runtimeDir?: string;
    log(code: string): void;
    startupMs?: number;
    backoff?: readonly number[];
    setTimer?: (fn: () => void, ms: number) => { cancel(): void };
    hookCommand?: string;
    /** How long a message handed to a CLI's API is not handed over again while no turn for it was seen */
    deliverRetryMs?: number;
    /** Tests: the live adapter of a harness, in place of the registry's */
    adapterFor?: (adapter: string) => LiveAdapter | null;
    /** Tests: skip the Unix socket the hooks talk to (events are fed with hook()) */
    hookSocket?: boolean;
    /** How long after SessionStart the start-up output is still searched for the CLI's refusal of the Channel */
    refusalScanAfterStartMs?: number;
}

const defaultTimer = (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); return { cancel: () => clearTimeout(t) }; };

export async function defaultReadHead(cwd: string): Promise<{ branch: string | null; sha: string | null }> {
    const branch = (await git(cwd, ['symbolic-ref', '--short', 'HEAD']).catch(() => '')).trim() || null;
    const sha = (await git(cwd, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    return { branch, sha: /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(sha) ? sha : null };
}

class LiveRun {
    state: LiveStateName = 'stopped';
    note: string | null = null;
    ring = new Ring();
    pty: PtyChild | null = null;
    wanted = true;
    confirmed = false;
    fastFailures = 0;
    restarts = 0;
    startedAt = 0;
    restartTimer: { cancel(): void } | null = null;
    startupTimer: { cancel(): void } | null = null;
    paceTimer: ReturnType<typeof setTimeout> | null = null;
    hookServer: NetServer | null = null;
    hookPath = '';
    plan: LaunchPlan | null = null;
    /** The harness's live adapter and this session's context, set at each start */
    adapter: LiveAdapter | null = null;
    ctx: LiveContext | null = null;
    /** What this start of the CLI opened (LiveStart), ended with it */
    start: LiveStart | null = null;
    /** `delivery: 'host'`: messages handed to this start's CLI and not yet seen as a turn; and those it has taken (the newest few hundred) */
    delivering = new Map<string, number>();
    taken = new Set<string>();
    turnOpen = false;
    /** Hook events of this run, handled one after another */
    hookChain: Promise<unknown> = Promise.resolve();
    /** A hook has fired since this start of the CLI (the startup watchdog's signal) */
    confirmedThisRun = false;
    /** This start of the CLI said it will not load the Channel */
    channelRefused = false;
    /** The start-up output still being searched for that (null: no longer looking) */
    scan: string | null = null;
    /** The scan ends at this time (ms), set when the CLI said it started */
    scanUntil: number | null = null;
    constructor(public spec: LiveSpec) {}
}

export class LiveManager {
    private runs = new Map<string, LiveRun>();
    private socket: LiveTransport | null = null;
    private readonly spawnPty: SpawnPty;
    private readonly runtimeDir: string;
    private readonly timer: NonNullable<LiveOptions['setTimer']>;

    constructor(private o: LiveOptions) {
        this.spawnPty = o.spawnPty ?? makeHelperPty(PTY_HELPER);
        this.runtimeDir = o.runtimeDir ?? (existsSync('/run/agora') ? '/run/agora' : tmpdir());
        this.timer = o.setTimer ?? defaultTimer;
    }

    sessionIds(): string[] { return [...this.runs.keys()]; }
    stateOf(id: string): { state: LiveStateName; note: string | null } | null { const r = this.runs.get(id); return r ? { state: r.state, note: r.note } : null; }

    /** Wire a connected transport. Called again after a reconnect: running sessions are re-announced. */
    attach(socket: LiveTransport): void {
        this.socket = socket;
        socket.on('live:desired', (m: { sessions?: unknown }) => { void this.reconcile(Array.isArray(m?.sessions) ? m.sessions : []).catch(() => this.o.log('live_reconcile_failed')); });
        socket.on('live:input', (m: { sessionId?: unknown; data?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            if (r?.pty && m.data instanceof Uint8Array && m.data.byteLength > 0 && m.data.byteLength <= 1 << 20) r.pty.write(Buffer.from(m.data));
        });
        socket.on('live:resize', (m: { sessionId?: unknown; cols?: unknown; rows?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            const cols = Number(m?.cols), rows = Number(m?.rows);
            if (r && Number.isInteger(cols) && Number.isInteger(rows) && cols >= 1 && cols <= 500 && rows >= 1 && rows <= 200) {
                r.spec.cols = cols; r.spec.rows = rows; r.pty?.resize(cols, rows);
            }
        });
        // Over its run-time limit (the server counts the steps): Escape, Escape again, Ctrl-C, then the CLI is stopped and started
        // again with its conversation resumed. Not a chat message, not a dialog answer.
        socket.on('live:interrupt', (m: { sessionId?: unknown; step?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            if (!r?.pty) return;
            const step = Number(m.step);
            if (step === 4) { r.confirmed = true; r.pty.kill(); return; }
            if (step !== 1 && step !== 2 && step !== 3) return;
            const pty = r.pty;
            const keys = () => { if (r.pty === pty) pty.write(Buffer.from(step === 3 ? '\x03' : '\x1b')); };
            // The CLI's own way to stop a turn, where it has one; the keys otherwise
            if (r.start?.interrupt) void r.start.interrupt(step).then(done => { if (!done) keys(); }, keys);
            else keys();
        });
        // `delivery: 'host'` (live-adapters.ts): the server hands this session's next message to the host, which passes it to the CLI's
        // own API. Never typed. Handed over once per start: a repeat of one the CLI has taken is answered with its receipt again, a
        // repeat of one still on its way is ignored, and one the CLI refused is forgotten so that the server's next try is passed on.
        socket.on('live:deliver', (m: { sessionId?: unknown; messageId?: unknown; text?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            const start = r?.start;
            if (!r || !start?.deliver || typeof m.messageId !== 'string' || !ID.test(m.messageId) || typeof m.text !== 'string' || !m.text || m.text.length > 64 * 1024) return;
            const messageId = m.messageId;
            if (r.taken.has(messageId)) { this.send('live:receipt', { sessionId: r.spec.sessionId, messageId }); return; }
            if (r.state !== 'idle' && r.state !== 'working') return;
            // Handed over a moment ago and not seen as a turn yet: the CLI's own events will say whether it took it. Only after
            // DELIVER_RETRY_MS without a sign is it handed over again (it may have been lost on the way).
            const since = r.delivering.get(messageId);
            if (since !== undefined && Date.now() - since < (this.o.deliverRetryMs ?? DELIVER_RETRY_MS)) return;
            r.delivering.set(messageId, Date.now());
            void start.deliver({ messageId, text: m.text }).then(ok => { if (!ok) r.delivering.delete(messageId); }, () => { r.delivering.delete(messageId); });
        });
        // A viewer joined: the CLI is asked to draw its screen again (a size change makes it redraw)
        socket.on('live:redraw', (m: { sessionId?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            if (!r?.pty) return;
            const pty = r.pty;
            pty.resize(r.spec.cols + 1, r.spec.rows);
            setTimeout(() => { if (r.pty === pty) pty.resize(r.spec.cols, r.spec.rows); }, 80).unref?.();
        });
        socket.on('live:pace', (m: { sessionId?: unknown; ms?: unknown }) => {
            const r = typeof m?.sessionId === 'string' ? this.runs.get(m.sessionId) : undefined;
            const ms = Math.min(Math.max(Number(m?.ms) || 0, 0), 2000);
            if (!r?.pty || !ms || r.paceTimer) return;
            r.pty.pause();
            r.paceTimer = setTimeout(() => { r.paceTimer = null; r.pty?.resume(); }, ms);
            r.paceTimer.unref?.();
        });
        // (Running sessions are announced once Agora's first `live:desired` of this connection has arrived:
        // before that it does not yet know them, and would ignore what is said about them.)
        this.announced = null;
    }
    detach(): void { this.socket = null; this.announced = null; }

    private announced: LiveTransport | null = null;
    private announce(): void {
        if (!this.socket || this.announced === this.socket) return;
        this.announced = this.socket;
        for (const r of this.runs.values()) {
            this.send('live:state', { sessionId: r.spec.sessionId, state: r.state, note: r.note });
            const snap = r.ring.snapshot();
            if (snap.length) this.send('live:replay', { sessionId: r.spec.sessionId, data: snap });
        }
    }

    private send(event: string, payload: unknown): void { if (this.socket?.connected) this.socket.emit(event, payload); }

    private setState(r: LiveRun, state: LiveStateName, note: string | null = null): void {
        // A CLI that refused the Channel is running, but no chat message reaches it: said for as long as that start lives
        if (note === null && r.channelRefused && (state === 'idle' || state === 'working')) note = 'channel_refused';
        if (r.state === state && r.note === note) return;
        r.state = state; r.note = note;
        this.send('live:state', { sessionId: r.spec.sessionId, state, note });
    }

    /** Start what the server wants and is not running; stop what it no longer wants. */
    async reconcile(want: unknown[]): Promise<void> {
        const specs: LiveSpec[] = [];
        for (const w of want) {
            const s = w as Partial<LiveSpec>;
            if (!s || typeof s.sessionId !== 'string' || !ID.test(s.sessionId) || typeof s.channelId !== 'string' || !ID.test(s.channelId) || typeof s.botId !== 'string' || !ID.test(s.botId)
                || typeof s.profile !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(s.profile)) continue;
            specs.push({
                sessionId: s.sessionId, channelId: s.channelId, channelName: typeof s.channelName === 'string' ? s.channelName.slice(0, 100) : '', botId: s.botId,
                conversation: typeof s.conversation === 'string' && CONVERSATION.test(s.conversation) ? s.conversation : null, profile: s.profile,
                cols: Number.isInteger(s.cols) && s.cols! >= 1 && s.cols! <= 500 ? s.cols! : 120, rows: Number.isInteger(s.rows) && s.rows! >= 1 && s.rows! <= 200 ? s.rows! : 32,
                model: typeof s.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,199}$/.test(s.model) ? s.model : null,
                effort: typeof s.effort === 'string' && /^[a-z]{1,10}$/.test(s.effort) ? s.effort : null,
            });
        }
        const keep = new Set(specs.map(s => s.sessionId));
        for (const [id, r] of [...this.runs]) if (!keep.has(id)) await this.stop(id);
        for (const spec of specs) {
            const existing = this.runs.get(spec.sessionId);
            if (existing) { existing.spec = { ...existing.spec, ...spec, cols: existing.spec.cols, rows: existing.spec.rows }; continue; }
            const run = new LiveRun(spec);
            run.confirmed = await this.loadConfirmed(spec);
            this.runs.set(spec.sessionId, run);
            await this.launch(run);
        }        this.announce();
    }

    async stop(id: string): Promise<void> {
        const r = this.runs.get(id);
        if (!r) return;
        r.wanted = false;
        r.restartTimer?.cancel(); r.startupTimer?.cancel();
        if (r.paceTimer) clearTimeout(r.paceTimer);
        r.pty?.kill();
        await this.endStart(r);
        r.hookServer?.close();
        if (r.hookPath) await unlink(r.hookPath).catch(() => {});
        this.runs.delete(id);
    }
    async stopAll(): Promise<void> { for (const id of [...this.runs.keys()]) await this.stop(id); }

    /** The harness's live adapter and what it needs to start this session; throws a code that names what is missing. */
    private async context(r: LiveRun): Promise<{ adapter: LiveAdapter; ctx: LiveContext }> {
        const { config } = this.o;
        const local = config.profiles[r.spec.profile];
        const token = config.botTokens[r.spec.botId];
        if (!local || !token) throw new Error('live_profile_unavailable');
        const adapter = (this.o.adapterFor ?? liveAdapterFor)(local.adapter);
        // A harness with no live terminal mode: said by name (the server refuses the setting too)
        if (!adapter) throw new Error(`live_not_supported ${local.adapter}`);
        await mkdir(local.stateDir, { recursive: true, mode: 0o700 });
        const ws = this.o.workspace ? await this.o.workspace(local, r.spec)
            : await ensureWorkspace(local, { session: { id: r.spec.sessionId }, profile: { name: r.spec.profile } }).then(w => ({ cwd: w.cwd, branch: w.branch }));
        const dir = join(local.stateDir, `live-${r.spec.sessionId.slice(-10)}`);
        await mkdir(dir, { recursive: true, mode: 0o700 });
        r.hookPath = join(this.runtimeDir, `live-${r.spec.sessionId.slice(-10)}.sock`);
        // (the conversation the server names, in the form this CLI takes; anything else is not passed to it)
        const spec = { ...r.spec, conversation: adapter.conversationId(r.spec.conversation) };
        return { adapter, ctx: { config, local, spec, token, cwd: ws.cwd, dir, hookPath: r.hookPath, hookCommand: this.o.hookCommand, resume: r.confirmed || r.fastFailures % 2 === 1,
            log: code => { if (/^[a-z0-9_]{1,40}(?: \d{1,6})?$/.test(code)) this.o.log(code); } } };
    }

    private async launch(r: LiveRun): Promise<void> {
        if (!r.wanted) return;
        try {
            const { adapter, ctx } = await this.context(r);
            r.adapter = adapter; r.ctx = ctx;
            await this.endStart(r);
            r.delivering.clear();
            r.start = await adapter.prepare(ctx);
            r.plan = r.start.plan;
            if (adapter.hookSignals && this.o.hookSocket !== false) await this.listenForHooks(r);
        } catch (err) {
            const code = (err as Error)?.message?.replace(/[^A-Za-z0-9_ ]/g, '').slice(0, 60) ?? '';
            this.o.log(`live_start_failed ${code}`);
            // A harness with no live terminal mode is not tried again: nothing about it changes until the host is updated
            if (code.startsWith('live_not_supported')) { this.setState(r, 'stopped', 'not_supported'); return; }
            this.setState(r, 'stopped', 'exited');
            this.scheduleRestart(r);
            return;
        }
        this.setState(r, r.restarts > 0 ? 'restarting' : 'starting', null);
        r.startedAt = Date.now();
        const plan = r.plan!;
        const pty = this.spawnPty({ cols: r.spec.cols, rows: r.spec.rows, cwd: plan.cwd, env: plan.env, command: plan.command });
        r.pty = pty;
        r.channelRefused = false;
        // Only a harness that can refuse pushed messages at start has its first screens searched for that
        r.scan = r.adapter?.startupRefused ? '' : null;
        r.scanUntil = null;
        pty.onData(d => {
            r.ring.push(Buffer.from(d));
            this.send('live:output', { sessionId: r.spec.sessionId, data: Buffer.from(d) });
            if (r.scan !== null && r.pty === pty) this.scanForRefusal(r, Buffer.from(d));
        });
        pty.onError(code => this.o.log(`live_pty_error ${code}`));
        pty.onExit(code => {
            if (r.pty !== pty) return;
            r.pty = null;
            void this.endStart(r);
            r.startupTimer?.cancel();
            if (r.hookServer) { r.hookServer.close(); r.hookServer = null; }
            if (!r.wanted) return;
            this.send('live:exited', { sessionId: r.spec.sessionId, code });
            r.fastFailures = Date.now() - r.startedAt < 10_000 ? r.fastFailures + 1 : 0;
            r.turnOpen = false;
            this.setState(r, 'restarting', 'exited');
            this.scheduleRestart(r);
        });
        // A CLI that is watched through its own API (not hooks): its signals come from this start's watch
        const start = r.start;
        start?.watch?.(sig => { if (r.start === start) void this.signal(r, sig).catch(() => {}); }, () => r.start === start && r.pty === pty);
        // A startup dialog (development-channel warning, trust folder, an update prompt) keeps the CLI from
        // reaching its first hook: nothing is typed for the owner; the session says it is waiting on them
        r.confirmedThisRun = false;
        r.startupTimer = this.timer(() => { if (r.wanted && !r.confirmedThisRun) this.setState(r, 'waiting', 'no_signal'); }, this.o.startupMs ?? STARTUP_MS);
    }

    /** The first screens of a start, searched for the CLI's own refusal of the Channel (never sent anywhere, never logged). */
    private scanForRefusal(r: LiveRun, d: Buffer): void {
        if (r.scanUntil !== null && Date.now() > r.scanUntil) { r.scan = null; return; }
        r.scan = (r.scan ?? '') + d.toString('latin1');
        if (r.adapter?.startupRefused?.(r.scan)) {
            r.scan = null;
            r.channelRefused = true;
            this.o.log('live_channel_refused');
            // Said at once if the CLI is already up; otherwise with its first idle (setState adds the note)
            if (r.state === 'idle' || r.state === 'working') this.setState(r, r.state, null);
        } else if (r.scan.length > REFUSAL_SCAN_BYTES) r.scan = null;
    }

    /** End what the current start of the CLI opened beside its terminal. */
    private async endStart(r: LiveRun): Promise<void> {
        const start = r.start;
        r.start = null;
        if (start?.cleanup) await Promise.resolve(start.cleanup()).catch(() => this.o.log('live_cleanup_failed'));
    }

    private scheduleRestart(r: LiveRun): void {
        if (!r.wanted) return;
        const table = this.o.backoff ?? RESTART_BACKOFF;
        const delay = table[Math.min(r.restarts, table.length - 1)];
        r.restarts++;
        r.restartTimer = this.timer(() => { r.restartTimer = null; void this.launch(r); }, delay);
    }

    // ─── Hooks ───

    private async listenForHooks(r: LiveRun): Promise<void> {
        if (r.hookServer) return;
        await unlink(r.hookPath).catch(() => {});
        const server = createServer(conn => {
            let buf = '';
            conn.setEncoding('utf8');
            conn.on('data', d => {
                buf += d;
                if (buf.length > 128 * 1024) { conn.destroy(); return; }
                const nl = buf.indexOf('\n');
                if (nl < 0) return;
                const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
                try { const m = JSON.parse(line); void this.onHook(r, m?.event, m?.payload).catch(() => {}); } catch { /* not ours */ }
                conn.end();
            });
            conn.on('error', () => {});
        });
        await new Promise<void>((res, rej) => { server.once('error', rej); server.listen(r.hookPath, () => res()); });
        await chmod(r.hookPath, 0o600).catch(() => {});
        r.hookServer = server;
    }

    /** A hook event for a session, as the hook socket delivers it (tests call this directly). */
    async hook(sessionId: string, event: unknown, payload: unknown): Promise<void> {
        const r = this.runs.get(sessionId);
        if (r) await this.onHook(r, event, payload);
    }

    /** One hook event from the CLI. The CLI is the agent's own program: this is its report, not proof. */
    private async onHook(r: LiveRun, event: unknown, payload: any): Promise<void> {
        for (const signal of r.adapter?.hookSignals?.(event, payload) ?? []) await this.signal(r, signal);
    }

    /** One signal from the CLI (a hook, or the adapter's watch of the CLI's own API), handled in the order they arrived. */
    private signal(r: LiveRun, signal: LiveSignal): Promise<void> {
        // One at a time: a fast end of a turn must not be sent before its start
        const run = r.hookChain.then(() => this.handleSignal(r, signal), () => this.handleSignal(r, signal));
        r.hookChain = run.catch(() => {});
        return run;
    }

    private async handleSignal(r: LiveRun, signal: LiveSignal): Promise<void> {
        const id = r.spec.sessionId;
        switch (signal.kind) {
            case 'started':
                r.confirmed = true; r.confirmedThisRun = true; r.fastFailures = 0; r.restarts = 0;
                r.startupTimer?.cancel();
                // The start-up screens are nearly over: what the session shows after them is not searched
                if (r.scan !== null && r.scanUntil === null) r.scanUntil = Date.now() + (this.o.refusalScanAfterStartMs ?? REFUSAL_SCAN_AFTER_START_MS);
                await this.rememberConfirmed(r);
                if (!r.turnOpen) this.setState(r, 'idle', null);
                break;
            case 'prompt': {
                r.confirmedThisRun = true;
                r.startupTimer?.cancel();
                const messageId = signal.messageId;
                // A turn has begun: from here the screen is the conversation, and is not searched for the start-up refusal
                r.scan = null;
                // The CLI took a pushed message: the proof that its delivery path carries
                if (messageId) {
                    r.delivering.delete(messageId);
                    r.taken.add(messageId);
                    if (r.taken.size > 300) r.taken.delete(r.taken.values().next().value!);
                    this.send('live:receipt', { sessionId: id, messageId });
                }
                if (r.turnOpen) await this.endTurn(r, 'interrupted');
                r.turnOpen = true;
                this.setState(r, 'working', null);
                const head = await (this.o.readHead ?? defaultReadHead)(r.plan!.branchCwd).catch(() => ({ branch: null, sha: null }));
                this.send('live:turn', { sessionId: id, phase: 'start', messageId, source: messageId ? 'message' : 'typed', branch: head.branch, sha: head.sha });
                break;
            }
            case 'activity':
                if (r.state === 'waiting') this.setState(r, 'working', null);
                else if (!r.turnOpen) {
                    // Work with no prompt before it: the CLI is working on something nobody typed here. Reported, so
                    // a pushed message whose prompt signal did not arrive still counts as taken, and the state is not a false "idle".
                    r.confirmedThisRun = true;
                    r.startupTimer?.cancel();
                    r.turnOpen = true;
                    this.send('live:receipt', { sessionId: id });
                    this.setState(r, 'working', null);
                    const head = await (this.o.readHead ?? defaultReadHead)(r.plan!.branchCwd).catch(() => ({ branch: null, sha: null }));
                    this.send('live:turn', { sessionId: id, phase: 'start', messageId: null, source: 'activity', branch: head.branch, sha: head.sha });
                }
                break;
            case 'waiting':
                this.setState(r, 'waiting', 'notification');
                break;
            case 'idle':
                await this.endTurn(r, 'stop_hook');
                this.setState(r, 'idle', null);
                break;
            case 'usage':
                if (r.adapter?.tokensMeasured && Number.isSafeInteger(signal.tokens) && signal.tokens > 0) {
                    const { kind: _kind, ...usage } = signal;
                    this.send('live:usage', { sessionId: id, ...usage });
                }
                break;
        }
    }

    private async endTurn(r: LiveRun, signal: 'stop_hook' | 'interrupted'): Promise<void> {
        if (!r.turnOpen) return;
        r.turnOpen = false;
        const head = await (this.o.readHead ?? defaultReadHead)(r.plan!.branchCwd).catch(() => ({ branch: null, sha: null }));
        this.send('live:turn', { sessionId: r.spec.sessionId, phase: 'end', signal, branch: head.branch, sha: head.sha });
    }

    // A restart resumes the conversation only if it ever started: remembered in the state directory, beside the session's files
    private async rememberConfirmed(r: LiveRun): Promise<void> {
        const local = this.o.config.profiles[r.spec.profile];
        if (!local) return;
        await writeFile(join(local.stateDir, `live-${r.spec.sessionId.slice(-10)}`, 'started'), '1', { mode: 0o600 }).catch(() => {});
    }
    async loadConfirmed(spec: LiveSpec): Promise<boolean> {
        const local = this.o.config.profiles[spec.profile];
        if (!local) return false;
        return (await readFile(join(local.stateDir, `live-${spec.sessionId.slice(-10)}`, 'started'), 'utf8').catch(() => '')) === '1';
    }
}

// ─── The connection to Agora ───

export interface LiveLoopOptions {
    /** Agora as the box sees it (the edge) */
    instance: string;
    /** The host token; held in memory */
    token: string;
    config: Config;
    signal: AbortSignal;
    log(code: string): void;
    connect?: (url: string, auth: Record<string, unknown>) => Socket;
    /** Does any agent of this host run in live terminal mode? Without it the socket is opened only for such a host. */
    enabled?: (signal: AbortSignal) => Promise<boolean>;
    manager?: LiveManager;
    retryMinMs?: number;
    retryMaxMs?: number;
}

/**
 * Keep a socket to Agora's gateway as this box's live-terminal host, and serve sessions on it. Box mode
 * only. A server that doesn't know live terminals refuses the handshake: the loop retries slowly and
 * the per-wake runs, which this has nothing to do with, go on unaffected. Sessions keep running while
 * the connection is down; they are re-announced when it comes back.
 */
export async function liveLoop(o: LiveLoopOptions): Promise<void> {
    if (!inBox()) return;
    const connect = o.connect ?? ((url, auth) => io(url, { transports: ['websocket'], auth, reconnection: false, forceNew: true, timeout: 15000 }));
    const manager = o.manager ?? new LiveManager({ config: o.config, log: o.log });
    const origin = new URL(o.instance).origin;
    let delay = o.retryMinMs ?? 5000;
    let lastCode = '';
    while (!o.signal.aborted) {
        // No live terminal agent, no socket: asked again every half minute (a box that never uses it never opens one)
        if (o.enabled && !(await o.enabled(o.signal).catch(() => false))) {
            await new Promise<void>(r => { const t = setTimeout(r, o.retryMinMs ?? 30_000); o.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
            continue;
        }
        const socket = connect(origin, { type: 'live', token: o.token, liveProtocol: LIVE_PROTOCOL });
        const outcome = await new Promise<'lost' | 'refused'>(resolve => {
            let connected = false;
            const abort = () => { socket.disconnect(); resolve('lost'); };
            o.signal.addEventListener('abort', abort, { once: true });
            socket.on('connect', () => { connected = true; delay = o.retryMinMs ?? 5000; lastCode = ''; o.log('live_connected'); manager.attach(socket as unknown as LiveTransport); });
            socket.on('connect_error', (err: Error) => {
                const code = /^[A-Za-z0-9_ ]{1,60}$/.test(err.message) ? err.message.toLowerCase().replace(/ /g, '_') : 'connect_failed';
                if (code !== lastCode) { lastCode = code; o.log(`live_unavailable ${code}`); }
                socket.disconnect(); resolve('refused');
            });
            socket.on('disconnect', () => resolve(connected ? 'lost' : 'refused'));
        });
        manager.detach();
        socket.disconnect();
        if (o.signal.aborted) break;
        await new Promise<void>(r => { const t = setTimeout(r, delay); o.signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
        delay = lastCode === 'host_already_connected' ? (o.retryMinMs ?? 5000) : outcome === 'refused' ? Math.min(delay * 2, o.retryMaxMs ?? 5 * 60 * 1000) : (o.retryMinMs ?? 5000);
    }
    await manager.stopAll();
}
