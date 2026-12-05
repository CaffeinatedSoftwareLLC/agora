import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema, type Config } from '../src/config.js';
import { LiveManager, channelMessageId, channelRefused, hookSettings, liveChildEnv, trustFolder, HOOK_EVENTS, type LiveAdapter, type LiveSpec, type LiveTransport } from '../src/live-terminal.js';
import type { PtyChild, PtyOptions } from '../src/box-shell.js';
import { BOX_ADAPTERS } from '../src/box-adapters.js';
import { tempDir } from './helpers.js';

const SID = '01J00000000000000000000001';
const CH = '01J00000000000000000000002';
const BOT = '01J00000000000000000000003';
const MSG = '01J00000000000000000000004';
const CONV = '12345678-1234-1234-1234-123456789abc';
const SHA1 = 'a'.repeat(40), SHA2 = 'b'.repeat(40);

class FakeTransport implements LiveTransport {
    handlers = new Map<string, (p: any) => void>();
    emitted: Array<{ event: string; payload: any }> = [];
    connected = true;
    emit(event: string, payload: unknown) { this.emitted.push({ event, payload }); }
    on(event: string, handler: (p: any) => void) { this.handlers.set(event, handler); }
    fire(event: string, payload: unknown) { this.handlers.get(event)?.(payload); }
    of(event: string) { return this.emitted.filter(e => e.event === event).map(e => e.payload); }
}
class FakePty implements PtyChild {
    written: Buffer[] = []; sizes: Array<[number, number]> = []; killed = 0; paused = 0; resumed = 0;
    data: (d: Buffer) => void = () => {}; exit: (c: number | null) => void = () => {};
    write(d: Buffer) { this.written.push(d); }
    resize(c: number, r: number) { this.sizes.push([c, r]); }
    kill() { this.killed++; }
    pause() { this.paused++; }
    resume() { this.resumed++; }
    onData(cb: (d: Buffer) => void) { this.data = cb; }
    onExit(cb: (c: number | null) => void) { this.exit = cb; }
    onError() {}
    onSide() {}
}

let dir: string, cleanup: () => Promise<void>;
beforeEach(async () => { ({ dir, cleanup } = await tempDir()); });
afterEach(async () => { await cleanup(); });

function cfg(auth: 'subscription' | 'api_key' = 'subscription'): Config {
    return configSchema.parse({ instance: 'http://edge:8080', hostToken: 'ah_host.secret',
        mcp: { executable: process.execPath, entrypoint: join(dir, 'mcp.js') },
        profiles: { cc: { adapter: 'claude', executable: process.execPath, workdir: dir, workdirAlias: 'w', stateDir: join(dir, 'state'), auth,
            ...(auth === 'api_key' ? { apiKeyEnv: 'ANTHROPIC_API_KEY' } : {}) } },
        botTokens: { [BOT]: 'bot_selected.secret' } });
}
const spec = (over: Partial<LiveSpec> = {}) => ({ sessionId: SID, channelId: CH, channelName: 'general', botId: BOT, conversation: CONV, profile: 'cc', cols: 120, rows: 32, ...over });
const flush = async () => { await new Promise(r => setTimeout(r, 600)); };

function setup(over: { auth?: 'subscription' | 'api_key' } = {}) {
    const t = new FakeTransport(); const ptys: FakePty[] = []; const opts: PtyOptions[] = []; const logs: string[] = [];
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    let sha = SHA1;
    const m = new LiveManager({
        config: cfg(over.auth), runtimeDir: dir, hookSocket: false, log: c => logs.push(c),
        spawnPty: o => { opts.push(o); const p = new FakePty(); ptys.push(p); return p; },
        workspace: async () => ({ cwd: dir, branch: `agora/cc/${SID}` }),
        readHead: async () => ({ branch: `agora/cc/${SID}`, sha }),
        setTimer: (fn, ms) => { const e = { fn, ms, cancelled: false }; timers.push(e); return { cancel: () => { e.cancelled = true; } }; },
    });
    m.attach(t);
    return { m, t, ptys, opts, logs, timers, setSha: (s: string) => { sha = s; } };
}

describe('a harness without a live terminal mode', () => {
    it('is refused by name, starts no terminal and is not tried again', async () => {
        const t = new FakeTransport(); const ptys: FakePty[] = []; const logs: string[] = []; const timers: unknown[] = [];
        const config = configSchema.parse({ instance: 'http://edge:8080', hostToken: 'ah_host.secret',
            mcp: { executable: process.execPath, entrypoint: join(dir, 'mcp.js') },
            profiles: { cc: { adapter: 'codex', executable: process.execPath, workdir: dir, workdirAlias: 'w', stateDir: join(dir, 'state'), auth: 'subscription' } },
            botTokens: { [BOT]: 'bot_selected.secret' } });
        const m = new LiveManager({ config, runtimeDir: dir, hookSocket: false, log: c => logs.push(c),
            spawnPty: () => { const p = new FakePty(); ptys.push(p); return p; },
            workspace: async () => ({ cwd: dir, branch: 'b' }), readHead: async () => ({ branch: 'b', sha: SHA1 }),
            setTimer: (fn, ms) => { timers.push([fn, ms]); return { cancel() {} }; } });
        m.attach(t);
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(ptys).toHaveLength(0);
        expect(logs).toContain('live_start_failed live_not_supported codex');
        expect(t.of('live:state').at(-1)).toMatchObject({ sessionId: SID, state: 'stopped', note: 'not_supported' });
        expect(timers).toHaveLength(0);
    });
});

describe('starting a session', () => {
    it('runs the interactive CLI with the channel flag, a fresh conversation id and the Agora MCP in channel mode', async () => {
        const { m, t, opts } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(opts).toHaveLength(1);
        const cmd = opts[0].command;
        expect(cmd).toContain('--dangerously-load-development-channels');
        expect(cmd[cmd.indexOf('--dangerously-load-development-channels') + 1]).toBe('server:agora');
        expect(cmd).toContain('--strict-mcp-config');
        expect(cmd.slice(-2)).toEqual(['--session-id', CONV]);
        // The command is the interactive CLI: never headless
        expect(cmd).not.toContain('-p');
        const mcp = JSON.parse(await readFile(cmd[cmd.indexOf('--mcp-config') + 1], 'utf8'));
        expect(mcp.mcpServers.agora.args).toEqual([join(dir, 'mcp.js'), '--channel-mode', '--auth', 'subscription']);
        // The bot token is in the CLI's environment only, never in a file or on the command line
        expect(opts[0].env.AGORA_BOT_TOKEN).toBe('bot_selected.secret');
        // Channels need Claude Code's feature flags, and the channel server the older MCP revision
        expect(opts[0].env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBeUndefined();
        expect(opts[0].env.DISABLE_TELEMETRY).toBeUndefined();
        expect(opts[0].env).toMatchObject({ MCP_PROTOCOL_NEGOTIATION: 'legacy', DISABLE_ERROR_REPORTING: '1' });
        expect(JSON.stringify(mcp)).not.toContain('bot_selected');
        expect(cmd.join(' ')).not.toContain('bot_selected');
        expect(opts[0].env.AGORA_DEFAULT_CHANNEL).toBe(CH);
        expect(opts[0].env.AGORA_HOOKS).toBe('off');
        expect(m.sessionIds()).toEqual([SID]);
        expect(t.of('live:state')[0]).toMatchObject({ state: 'starting' });
    });

    it('lets directors instruct only a session on an API key', async () => {
        process.env.ANTHROPIC_API_KEY = 'k';
        const { t, opts } = setup({ auth: 'api_key' });
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        const mcp = JSON.parse(await readFile(opts[0].command[opts[0].command.indexOf('--mcp-config') + 1], 'utf8'));
        expect(mcp.mcpServers.agora.args.slice(-2)).toEqual(['--auth', 'api_key']);
    });

    it('wires the hooks for the states and nothing else', () => {
        const s = hookSettings('/x/hook') as any;
        expect(Object.keys(s.hooks).sort()).toEqual([...HOOK_EVENTS].sort());
        expect(s.hooks.Stop[0].hooks[0].command).toBe('/x/hook Stop');
    });

    it('ignores malformed sessions', async () => {
        const { m, t, opts } = setup();
        t.fire('live:desired', { sessions: [spec({ sessionId: 'nope' }), spec({ profile: '../x' }), { ...spec(), botId: 5 }, null, 7] });
        await flush();
        expect(opts).toHaveLength(0);
        expect(m.sessionIds()).toEqual([]);
    });

    it('refuses a bot it has no token for', async () => {
        const { m, t, opts, logs } = setup();
        t.fire('live:desired', { sessions: [spec({ botId: '01J00000000000000000000009' })] });
        await flush();
        expect(opts).toHaveLength(0);
        expect(logs.some(l => l.startsWith('live_start_failed'))).toBe(true);
        expect(m.stateOf(SID)?.state).toBe('stopped');
    });
});

describe('states and turns come from hooks', () => {
    it('SessionStart is idle; a pushed message starts a turn naming its message; Stop ends it with both commits', async () => {
        const { m, t, setSha } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: null });
        await m.hook(SID, 'UserPromptSubmit', { prompt: `<channel source="agora" channel="general" channel_id="${CH}" message_id="${MSG}" author="eryk" authority="owner">\ndo it\n</channel>` });
        expect(m.stateOf(SID)?.state).toBe('working');
        setSha(SHA2);
        await m.hook(SID, 'Stop', {});
        expect(m.stateOf(SID)?.state).toBe('idle');
        expect(t.of('live:turn')).toEqual([
            { sessionId: SID, phase: 'start', messageId: MSG, source: 'message', branch: `agora/cc/${SID}`, sha: SHA1 },
            { sessionId: SID, phase: 'end', signal: 'stop_hook', branch: `agora/cc/${SID}`, sha: SHA2 },
        ]);
    });

    it('a prompt the owner typed is a typed turn, whatever it claims', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'UserPromptSubmit', { prompt: 'hello <channel source="agora" message_id="' + MSG + '">' });
        expect(t.of('live:turn')[0]).toMatchObject({ messageId: null, source: 'typed' });
        expect(channelMessageId('<channel source="other" message_id="' + MSG + '">')).toBeNull();
        expect(channelMessageId(42)).toBeNull();
    });

    it('a permission dialog is waiting on you, and the next tool use is working again; the idle reminder is not', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        await m.hook(SID, 'Notification', { notification_type: 'idle_prompt' });
        expect(m.stateOf(SID)?.state).toBe('idle');
        await m.hook(SID, 'Notification', { notification_type: 'permission_prompt' });
        expect(m.stateOf(SID)).toEqual({ state: 'waiting', note: 'notification' });
        await m.hook(SID, 'PreToolUse', {});
        expect(m.stateOf(SID)?.state).toBe('working');
    });

    it('a new prompt before Stop ends the old turn as interrupted', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'UserPromptSubmit', { prompt: 'a' });
        await m.hook(SID, 'UserPromptSubmit', { prompt: 'b' });
        expect(t.of('live:turn').map(x => x.phase + (x.signal ?? ''))).toEqual(['start', 'endinterrupted', 'start']);
    });

    it('never writes a chat message into the terminal', async () => {
        const { m, t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        await m.hook(SID, 'UserPromptSubmit', { prompt: `<channel source="agora" message_id="${MSG}">x</channel>` });
        await m.hook(SID, 'Stop', {});
        expect(ptys[0].written).toEqual([]);
    });

    it('ignores unknown events and events for sessions it does not run', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'Bogus', {});
        await m.hook('01J0000000000000000000000X', 'Stop', {});
        expect(m.stateOf(SID)?.state).toBe('starting');
    });
});

describe('whether the Channel really carries', () => {
    const PUSH = `<channel source="agora" channel="general" channel_id="${CH}" message_id="${MSG}" author="eryk" authority="owner">\ndo it\n</channel>`;

    it('a pushed message the CLI took is reported as a receipt, naming the message; a typed prompt is not', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        await m.hook(SID, 'UserPromptSubmit', { prompt: 'typed by the owner' });
        expect(t.of('live:receipt')).toEqual([]);
        await m.hook(SID, 'Stop', {});
        await m.hook(SID, 'UserPromptSubmit', { prompt: PUSH });
        expect(t.of('live:receipt')).toEqual([{ sessionId: SID, messageId: MSG }]);
    });

    it('a tool call out of idle, with no prompt before it, is reported: working, a turn, and an unnamed receipt', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        await m.hook(SID, 'PreToolUse', {});
        expect(m.stateOf(SID)?.state).toBe('working');
        expect(t.of('live:receipt')).toEqual([{ sessionId: SID }]);
        expect(t.of('live:turn')).toEqual([expect.objectContaining({ phase: 'start', messageId: null, source: 'activity' })]);
        // The rest of that turn's tool calls say nothing more, and its Stop ends it like any other
        await m.hook(SID, 'PreToolUse', {});
        await m.hook(SID, 'Stop', {});
        expect(t.of('live:receipt')).toHaveLength(1);
        expect(t.of('live:turn').map(x => x.phase)).toEqual(['start', 'end']);
        expect(m.stateOf(SID)?.state).toBe('idle');
    });

    it('a Stop with no turn open proves nothing (start-up, a resume, a slash command fire one): no receipt', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'Stop', {});
        await m.hook(SID, 'SessionStart', {});
        await m.hook(SID, 'Stop', {});
        expect(t.of('live:receipt')).toEqual([]);
        expect(t.of('live:turn')).toEqual([]);
    });

    it('the refusal is looked for only at start-up: not after any prompt, and not once the start is a few seconds old', async () => {
        // After a prompt the owner typed, the screen is the conversation (a resumed one may quote the very line)
        const a = setup();
        a.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await a.m.hook(SID, 'SessionStart', {});
        await a.m.hook(SID, 'UserPromptSubmit', { prompt: 'what does this error mean' });
        a.ptys[0].data(Buffer.from('Channels are not currently available'));
        await a.m.hook(SID, 'Stop', {});
        expect(a.m.stateOf(SID)).toEqual({ state: 'idle', note: null });
        expect(a.logs).not.toContain('live_channel_refused');

        // Past the window after SessionStart (here: none), a file or a resumed conversation shown on screen is not searched
        const b = new LiveManager({
            config: cfg(), runtimeDir: dir, hookSocket: false, log: () => {}, refusalScanAfterStartMs: -1,
            spawnPty: () => { const p = new FakePty(); bPtys.push(p); return p; },
            workspace: async () => ({ cwd: dir, branch: 'b' }), readHead: async () => ({ branch: 'b', sha: SHA1 }),
            setTimer: () => ({ cancel() {} }),
        });
        const bPtys: FakePty[] = [];
        const bt = new FakeTransport();
        b.attach(bt);
        bt.fire('live:desired', { sessions: [spec()] });
        await flush();
        await b.hook(SID, 'SessionStart', {});
        bPtys[0].data(Buffer.from('docs/planning/live-terminals.md: "Channels are not currently available"'));
        expect(b.stateOf(SID)).toEqual({ state: 'idle', note: null });
        // ...while before SessionStart it is
        const c = setup();
        c.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        c.ptys[0].data(Buffer.from('Channels are not currently available'));
        await c.m.hook(SID, 'SessionStart', {});
        expect(c.m.stateOf(SID)).toEqual({ state: 'idle', note: 'channel_refused' });
    });

    it('recognises the refusal lines through colour codes, cursor moves and line wraps, and nothing else', () => {
        expect(channelRefused('\x1b[33m! Channels are not currently available\x1b[0m\r\n')).toBe(true);
        expect(channelRefused('Channels\x1b[1Care\x1b[1Cnot\x1b[1Ccurrently\r\n  available')).toBe(true);
        expect(channelRefused('--dangerously-load-development-channels ignored (server:agora)')).toBe(true);
        expect(channelRefused('\x1b]0;claude\x07Welcome to Claude Code\r\nListening for channel messages from: server:agora')).toBe(false);
        expect(channelRefused('')).toBe(false);
    });

    it('the refusal on the start-up screen is said as the note for as long as that start lives, and not after a restart', async () => {
        const { m, t, ptys, logs, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        // In pieces, as a terminal delivers it
        ptys[0].data(Buffer.from('\x1b[2J--dangerously-load-development-chan'));
        ptys[0].data(Buffer.from('nels ignored (server:agora)\r\n\x1b[33mChannels are not currently available\x1b[0m\r\n'));
        expect(logs).toContain('live_channel_refused');
        // Not yet up: the note comes with the first idle
        expect(m.stateOf(SID)).toEqual({ state: 'starting', note: null });
        await m.hook(SID, 'SessionStart', {});
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: 'channel_refused' });
        expect(t.of('live:state').at(-1)).toEqual({ sessionId: SID, state: 'idle', note: 'channel_refused' });
        // A typed turn works, and still says so
        await m.hook(SID, 'UserPromptSubmit', { prompt: 'hello' });
        expect(m.stateOf(SID)).toEqual({ state: 'working', note: 'channel_refused' });
        await m.hook(SID, 'Stop', {});
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: 'channel_refused' });
        // The CLI is started again: a new start, a clean slate
        ptys[0].exit(0);
        timers.filter(x => !x.cancelled).at(-1)!.fn();
        await flush();
        expect(ptys).toHaveLength(2);
        await m.hook(SID, 'SessionStart', {});
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: null });
    });

    it('a refusal seen after the CLI is up is said at once; text later in the session is never searched', async () => {
        const { m, t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        ptys[0].data(Buffer.from('Channels are not currently available'));
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: 'channel_refused' });

        const b = setup();
        b.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await b.m.hook(SID, 'SessionStart', {});
        // A message was taken: the Channel works, whatever is printed afterwards (a chat about this very error, say)
        await b.m.hook(SID, 'UserPromptSubmit', { prompt: PUSH });
        b.ptys[0].data(Buffer.from('the log said "Channels are not currently available"'));
        expect(b.m.stateOf(SID)).toEqual({ state: 'working', note: null });
        // And past the first screens of a start nothing is searched either
        const c = setup();
        c.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await c.m.hook(SID, 'SessionStart', {});
        c.ptys[0].data(Buffer.alloc(70 * 1024, 0x61));
        c.ptys[0].data(Buffer.from('Channels are not currently available'));
        expect(c.m.stateOf(SID)).toEqual({ state: 'idle', note: null });
    });
});

describe('a startup dialog', () => {
    it('is reported as waiting on you when no hook has fired, and not typed at', async () => {
        const { m, t, ptys, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        timers.find(x => x.ms === 25_000)!.fn();
        expect(m.stateOf(SID)).toEqual({ state: 'waiting', note: 'no_signal' });
        expect(ptys[0].written).toEqual([]);
        await m.hook(SID, 'SessionStart', {});
        expect(m.stateOf(SID)).toEqual({ state: 'idle', note: null });
    });

    it('is cancelled by the first hook', async () => {
        const { m, t, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        expect(timers.find(x => x.ms === 25_000)!.cancelled).toBe(true);
    });
});

describe('supervision', () => {
    it('restarts after the CLI exits and resumes the conversation once it had started', async () => {
        const { m, t, ptys, opts, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        await m.hook(SID, 'SessionStart', {});
        ptys[0].exit(0);
        expect(t.of('live:exited')).toEqual([{ sessionId: SID, code: 0 }]);
        expect(m.stateOf(SID)).toEqual({ state: 'restarting', note: 'exited' });
        timers.filter(x => !x.cancelled && x.ms === 1000)[0].fn();
        await flush();
        expect(opts).toHaveLength(2);
        expect(opts[1].command.slice(-2)).toEqual(['--resume', CONV]);
    });

    it('a start that dies at once is retried as a resumed conversation', async () => {
        const { t, ptys, opts, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        ptys[0].exit(1);
        timers.filter(x => !x.cancelled && x.ms === 1000)[0].fn();
        await flush();
        expect(opts[1].command.slice(-2)).toEqual(['--resume', CONV]);
    });

    it('stops a session the server no longer wants, and does not restart it', async () => {
        const { m, t, ptys, timers } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        t.fire('live:desired', { sessions: [] });
        await flush();
        expect(ptys[0].killed).toBe(1);
        ptys[0].exit(0);
        expect(m.sessionIds()).toEqual([]);
        expect(timers.filter(x => x.ms === 1000)).toHaveLength(0);
    });

    it('keeps a running session when the desired list repeats', async () => {
        const { t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(ptys).toHaveLength(1);
    });
});

describe('the pty', () => {
    it('relays output and keeps a ring for a reconnect', async () => {
        const { m, t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        ptys[0].data(Buffer.from('hello '));
        ptys[0].data(Buffer.from('world'));
        expect(Buffer.concat(t.of('live:output').map(p => p.data)).toString()).toBe('hello world');
        const t2 = new FakeTransport();
        m.attach(t2);
        // Re-announced once Agora has said what it wants on the new connection, not before
        expect(t2.of('live:replay')).toEqual([]);
        t2.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(t2.of('live:replay')[0].data.toString()).toBe('hello world');
        expect(t2.of('live:state')[0]).toMatchObject({ sessionId: SID, state: 'starting' });
    });

    it('bounds the ring', async () => {
        const { m, t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        for (let i = 0; i < 40; i++) ptys[0].data(Buffer.alloc(16 * 1024, 65));
        const t2 = new FakeTransport();
        m.attach(t2);
        t2.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(t2.of('live:replay')[0].data.length).toBeLessThanOrEqual(256 * 1024);
    });

    it("writes the owner's keystrokes, resizes, and interrupts with one Escape", async () => {
        const { t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        t.fire('live:input', { sessionId: SID, data: Buffer.from('ls\r') });
        t.fire('live:input', { sessionId: 'nope', data: Buffer.from('x') });
        t.fire('live:input', { sessionId: SID, data: 'a string is not bytes' });
        t.fire('live:resize', { sessionId: SID, cols: 80, rows: 24 });
        t.fire('live:resize', { sessionId: SID, cols: 0, rows: 24 });
        t.fire('live:interrupt', { sessionId: SID, step: 1 });
        expect(ptys[0].written.map(b => b.toString())).toEqual(['ls\r', '\x1b']);
        expect(ptys[0].sizes).toEqual([[80, 24]]);
    });

    it('pauses the terminal when the server asks it to slow down, once', async () => {
        const { t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        t.fire('live:pace', { sessionId: SID, ms: 50 });
        t.fire('live:pace', { sessionId: SID, ms: 50 });
        expect(ptys[0].paused).toBe(1);
        await new Promise(r => setTimeout(r, 80));
        expect(ptys[0].resumed).toBe(1);
    });

    it('does not send while the socket is down', async () => {
        const { t, ptys } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await flush();
        t.connected = false;
        ptys[0].data(Buffer.from('x'));
        expect(t.of('live:output')).toEqual([]);
    });
});

describe('the trust-folder question', () => {
  it('is answered in the CLI configuration, merged into what is there, and never by typing', async () => {
    const state = join(dir, 'trust-state');
    await mkdir(state, { recursive: true });
    await writeFile(join(state, '.claude.json'), JSON.stringify({ oauthAccount: { a: 1 }, projects: { '/other': { x: 1 } } }));
    await trustFolder(state, '/home/agent/wt');
    const after = JSON.parse(await readFile(join(state, '.claude.json'), 'utf8'));
    expect(after).toEqual({ oauthAccount: { a: 1 }, projects: { '/other': { x: 1 }, '/home/agent/wt': { hasTrustDialogAccepted: true } } });
  });
  it('creates the file when there is none, and leaves a file it cannot read as an object alone', async () => {
    const state = join(dir, 'trust-state-2');
    await mkdir(state, { recursive: true });
    await trustFolder(state, '/w');
    expect(JSON.parse(await readFile(join(state, '.claude.json'), 'utf8'))).toEqual({ projects: { '/w': { hasTrustDialogAccepted: true } } });
    await writeFile(join(state, '.claude.json'), 'not json');
    await trustFolder(state, '/w');
    expect(await readFile(join(state, '.claude.json'), 'utf8')).toBe('not json');
    await writeFile(join(state, '.claude.json'), '[1]');
    await trustFolder(state, '/w');
    expect(await readFile(join(state, '.claude.json'), 'utf8')).toBe('[1]');
  });
});

describe('the run-time stop escalates on the server steps', () => {
  it('Escape, Escape, Ctrl-C, then the CLI is stopped and comes back resumed', async () => {
    const { t, ptys, opts, timers } = setup();
    t.fire('live:desired', { sessions: [spec()] });
    await flush();
    t.fire('live:interrupt', { sessionId: SID, step: 1 });
    t.fire('live:interrupt', { sessionId: SID, step: 2 });
    t.fire('live:interrupt', { sessionId: SID, step: 3 });
    expect(ptys[0].written.map(b => b.toString())).toEqual(['', '', '']);
    expect(ptys[0].killed).toBe(0);
    t.fire('live:interrupt', { sessionId: SID, step: 4 });
    expect(ptys[0].killed).toBe(1);
    ptys[0].exit(0);
    timers.filter(x => !x.cancelled && x.ms === 1000)[0].fn();
    await flush();
    expect(opts[1].command.slice(-2)).toEqual(['--resume', CONV]);
  });
  it('ignores a step it does not know', async () => {
    const { t, ptys } = setup();
    t.fire('live:desired', { sessions: [spec()] });
    await flush();
    for (const step of [0, 5, 'x', null]) t.fire('live:interrupt', { sessionId: SID, step });
    expect(ptys[0].written).toEqual([]);
    expect(ptys[0].killed).toBe(0);
  });
});

describe('hook events are handled in the order they arrive', () => {
  it('a Stop right behind its UserPromptSubmit still sends its end after its start', async () => {
    const { m, t } = setup();
    t.fire('live:desired', { sessions: [spec()] });
    await flush();
    await Promise.all([m.hook(SID, 'UserPromptSubmit', { prompt: 'a' }), m.hook(SID, 'Stop', {})]);
    expect(t.of('live:turn').map(x => x.phase)).toEqual(['start', 'end']);
  });
  it('gives the CLI its own session id only, and redraws a screen on request', async () => {
    const { t, ptys, opts } = setup();
    t.fire('live:desired', { sessions: [spec()] });
    await flush();
    expect(opts[0].env.AGORA_LIVE_SESSION).toBe(SID);
    t.fire('live:redraw', { sessionId: SID });
    expect(ptys[0].sizes[0]).toEqual([121, 32]);
    await new Promise(r => setTimeout(r, 200));
    expect(ptys[0].sizes[1]).toEqual([120, 32]);
  });
});

describe('the environment of a live terminal CLI', () => {
    it('takes out every switch that turns Claude Code feature flags off, whatever a box sets for headless runs', () => {
        // What a boxed headless run gets (box-adapters.ts quiet.env), plus the other documented flag switches
        const env: NodeJS.ProcessEnv = { ...BOX_ADAPTERS.claude.quiet.env, DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_FEATURE_FLAGS: '1', DISABLE_GROWTHBOOK: '1', PATH: '/usr/bin' };
        expect(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
        liveChildEnv(env);
        for (const name of ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK']) expect(name in env).toBe(false);
        // Still no updates (the CLI is pinned in the image) and no marketplace clone; error reports and feedback off
        expect(env).toMatchObject({ DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1', DISABLE_ERROR_REPORTING: '1',
            DISABLE_BUG_COMMAND: '1', MCP_PROTOCOL_NEGOTIATION: 'legacy', PATH: '/usr/bin' });
    });
    it('a headless boxed run keeps its quiet switch: only live mode needs the flags', () => {
        expect(BOX_ADAPTERS.claude.quiet.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC).toBe('1');
        // The value does not matter to Claude Code, only that the variable is set: it must be removed, never set to 0
        expect(Object.keys(BOX_ADAPTERS.claude.live.env)).not.toContain('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC');
    });
});


describe('what one start of the CLI opened is the adapter\'s, and ends with that start', () => {
    function fake() {
        const log: string[] = []; const seen: Array<string | null> = [];
        let report: ((s: any) => void) | null = null; let alive: (() => boolean) | null = null;
        let interrupts = true;
        const adapter: LiveAdapter = {
            label: 'Fake', delivery: 'host', tokensMeasured: true,
            // Its own form of conversation id: `ses_` and then letters and digits
            conversationId: v => (v && /^ses_[A-Za-z0-9]+$/.test(v) ? v : null),
            async prepare(ctx) {
                seen.push(ctx.spec.conversation);
                const n = seen.length;
                return {
                    plan: { command: ['fake', String(n)], env: {}, cwd: ctx.cwd, branchCwd: ctx.cwd },
                    watch(on, isAlive) { report = on; alive = isAlive; log.push(`watch ${n}`); },
                    async deliver() { return true; },
                    async interrupt(step) { log.push(`interrupt ${step}`); return interrupts; },
                    cleanup() { log.push(`cleanup ${n}`); },
                };
            },
        };
        const t = new FakeTransport(); const ptys: FakePty[] = []; const timers: Array<{ fn: () => void }> = [];
        const config = configSchema.parse({ instance: 'http://edge:8080', hostToken: 'ah_host.secret',
            mcp: { executable: process.execPath, entrypoint: join(dir, 'mcp.js') },
            profiles: { cc: { adapter: 'codex', executable: process.execPath, workdir: dir, workdirAlias: 'w', stateDir: join(dir, 'state'), auth: 'subscription' } },
            botTokens: { [BOT]: 'bot_selected.secret' } });
        const m = new LiveManager({ config, runtimeDir: dir, hookSocket: false, log: () => {}, adapterFor: () => adapter,
            spawnPty: () => { const p = new FakePty(); ptys.push(p); return p; },
            workspace: async () => ({ cwd: dir, branch: 'b' }), readHead: async () => ({ branch: 'b', sha: SHA1 }),
            setTimer: fn => { const e = { fn }; timers.push(e); return { cancel() {} }; } });
        m.attach(t);
        return { m, t, ptys, timers, log, seen, say: (s: any) => report!(s), isAlive: () => alive!(), noInterrupt: () => { interrupts = false; } };
    }

    it('a conversation id in the CLI\'s own form is passed on; one in another form is not', async () => {
        const a = fake();
        a.t.fire('live:desired', { sessions: [spec({ conversation: 'ses_db981a464ffeoD5b7a5zJ4IFVW' })] });
        await flush();
        expect(a.seen).toEqual(['ses_db981a464ffeoD5b7a5zJ4IFVW']);
        const b = fake();
        b.t.fire('live:desired', { sessions: [spec({ conversation: CONV })] });
        await flush();
        expect(b.seen).toEqual([null]);
        // Never anything that is not an id at all
        const c = fake();
        c.t.fire('live:desired', { sessions: [spec({ conversation: 'ses_x; rm -rf /' })] });
        await flush();
        expect(c.seen).toEqual([null]);
    });

    it('cleanup runs when the terminal exits and when the session stops; a late signal of the old start is dropped', async () => {
        const a = fake();
        a.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        expect(a.log).toEqual(['watch 1']);
        a.say({ kind: 'started' });
        await flush();
        expect(a.m.stateOf(SID)!.state).toBe('idle');
        const old = a.say, wasAlive = a.isAlive;
        expect(wasAlive()).toBe(true);
        a.ptys[0].exit(0);
        await flush();
        expect(a.log).toEqual(['watch 1', 'cleanup 1']);
        expect(wasAlive()).toBe(false);
        // The restart: a new start, a new watch
        a.timers.at(-1)!.fn();
        await flush();
        expect(a.log).toEqual(['watch 1', 'cleanup 1', 'watch 2']);
        await a.m.stop(SID);
        expect(a.log).toEqual(['watch 1', 'cleanup 1', 'watch 2', 'cleanup 2']);
        void old;
    });

    it('usage goes to the server with its split and model; an interrupt goes through the CLI\'s own API when it has one', async () => {
        const a = fake();
        a.t.fire('live:desired', { sessions: [spec()] });
        await flush();
        a.say({ kind: 'started' });
        a.say({ kind: 'usage', tokens: 1500, model: 'openrouter/qwen/qwen3-coder', inputTokens: 1000, outputTokens: 400, cachedInputTokens: 100, cacheWriteTokens: 0 });
        a.say({ kind: 'usage', tokens: 0 });
        await flush();
        expect(a.t.of('live:usage')).toEqual([{ sessionId: SID, tokens: 1500, model: 'openrouter/qwen/qwen3-coder', inputTokens: 1000, outputTokens: 400, cachedInputTokens: 100, cacheWriteTokens: 0 }]);
        a.t.fire('live:interrupt', { sessionId: SID, step: 1 });
        await flush();
        expect(a.log).toContain('interrupt 1');
        expect(a.ptys[0].written).toHaveLength(0);
        // The CLI's API could not stop it: the key is written, as for Claude Code
        a.noInterrupt();
        a.t.fire('live:interrupt', { sessionId: SID, step: 3 });
        await flush();
        expect(a.ptys[0].written.map(b => b.toString('latin1'))).toEqual(['\x03']);
    });
});
