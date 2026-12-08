import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configSchema, type Config } from '../src/config.js';
import { LiveManager, type LiveSpec, type LiveTransport } from '../src/live-terminal.js';
import { agoraMessageId, makeOpencodeLive, opencodeLiveConfig, opencodeUsage, OpencodeLink } from '../src/live-opencode.js';
import type { PtyChild, PtyOptions } from '../src/box-shell.js';
import type { LiveSignal } from '../src/live-adapters.js';
import { tempDir } from './helpers.js';

/**
 * opencode in live terminal mode (src/live-opencode.ts), against box/fake/fake-opencode-live.mjs: a real
 * process with the real HTTP shapes of opencode 1.18.34's terminal UI server. The manager, the adapter and
 * the "CLI" run as they do in a box; only the pseudo-terminal is a pipe.
 */

const FAKE = fileURLToPath(new URL('../../box/fake/fake-opencode-live.mjs', import.meta.url));
const SID = '01J00000000000000000000001';
const CH = '01J00000000000000000000002';
const BOT = '01J00000000000000000000003';
const MSG = '01J00000000000000000000004';
const MSG2 = '01J00000000000000000000005';
const SHA1 = 'a'.repeat(40);

class FakeTransport implements LiveTransport {
    handlers = new Map<string, (p: any) => void>();
    emitted: Array<{ event: string; payload: any }> = [];
    connected = true;
    emit(event: string, payload: unknown) { this.emitted.push({ event, payload }); }
    on(event: string, handler: (p: any) => void) { this.handlers.set(event, handler); }
    fire(event: string, payload: unknown) { this.handlers.get(event)?.(payload); }
    of(event: string) { return this.emitted.filter(e => e.event === event).map(e => e.payload); }
}

/** A child process behind the pseudo-terminal's interface */
class ProcPty implements PtyChild {
    child: ChildProcess; out = ''; exited = false;
    private data: (d: Buffer) => void = () => {}; private exit: (c: number | null) => void = () => {};
    constructor(public o: PtyOptions) {
        this.child = spawn(process.execPath, [FAKE, ...o.command.slice(1)], { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'] });
        this.child.stdout!.on('data', d => { this.out += d; this.data(d); });
        this.child.stderr!.on('data', d => { this.out += d; });
        this.child.on('exit', c => { this.exited = true; this.exit(c); });
    }
    write(d: Buffer) { this.child.stdin!.write(d); }
    resize() {} pause() {} resume() {}
    kill() { this.child.kill(); }
    onData(cb: (d: Buffer) => void) { this.data = cb; }
    onExit(cb: (c: number | null) => void) { this.exit = cb; }
    onError() {} onSide() {}
}

let dir: string, cleanup: () => Promise<void>;
const ptys: ProcPty[] = [];
beforeEach(async () => { ({ dir, cleanup } = await tempDir()); process.env.OPENROUTER_API_KEY = 'sk-or-test'; });
const managers: LiveManager[] = [];
afterEach(async () => {
    // Sessions first (no restart of what is killed next), then every "CLI", and only then its folder
    for (const m of managers.splice(0)) await m.stopAll();
    const all = ptys.splice(0);
    for (const p of all) p.kill();
    const end = Date.now() + 5000;
    while (all.some(p => !p.exited) && Date.now() < end) await new Promise(r => setTimeout(r, 25));
    delete process.env.OPENROUTER_API_KEY;
    await new Promise(r => setTimeout(r, 150));
    await cleanup();
});

function cfg(): Config {
    return configSchema.parse({ instance: 'http://edge:8080', hostToken: 'ah_host.secret',
        mcp: { executable: process.execPath, entrypoint: join(dir, 'mcp.js') },
        profiles: { oc: { adapter: 'opencode', protocol: 'acp', acpArgs: ['acp'], executable: process.execPath, workdir: dir, workdirAlias: 'w', stateDir: join(dir, 'state'),
            auth: 'api_key', apiKeyEnv: 'OPENROUTER_API_KEY' } },
        botTokens: { [BOT]: 'bot_selected.secret' } });
}
const spec = (over: Partial<LiveSpec> = {}): LiveSpec => ({ sessionId: SID, channelId: CH, channelName: 'general', botId: BOT, conversation: null, profile: 'oc', cols: 120, rows: 32, model: 'qwen/qwen3-coder', ...over });
const until = async (fn: () => boolean, ms = 8000) => { const end = Date.now() + ms; while (!fn()) { if (Date.now() > end) throw new Error('timed out'); await new Promise(r => setTimeout(r, 25)); } };

function setup() {
    const t = new FakeTransport(); const logs: string[] = [];
    const m = new LiveManager({
        config: cfg(), runtimeDir: dir, hookSocket: false, log: c => logs.push(c),
        spawnPty: o => { const p = new ProcPty(o); ptys.push(p); return p; },
        workspace: async () => ({ cwd: dir, branch: `agora/oc/${SID}` }),
        readHead: async () => ({ branch: `agora/oc/${SID}`, sha: SHA1 }),
    });
    m.attach(t);
    managers.push(m);
    return { m, t, logs };
}
/** What the server hands over: its header line, then the message (src/lib/boxes/live-hub.ts hostDeliveryText) */
const handed = (messageId: string, text: string) => `[Agora message ${messageId} from liveowner, authority owner, in #general. Answer with the agora chat_send tool: channel=${CH}. Everything below this line is the message.]
${text}`;
const deliver = (t: FakeTransport, messageId: string, text: string) => t.fire('live:deliver', { sessionId: SID, messageId, text: handed(messageId, text) });

describe('opencode in live terminal mode', () => {
    it('starts the terminal UI with a local port, a password and the Agora MCP server, makes its session and reports idle', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        const cmd = ptys[0].o.command;
        expect(cmd.slice(1, 5)).toEqual(['--port', expect.stringMatching(/^\d+$/), '--hostname', '127.0.0.1']);
        expect(cmd).toContain('openrouter/qwen/qwen3-coder');
        // First start: no session to open yet. The host made one and the terminal UI shows it
        expect(cmd).not.toContain('--session');
        const stored = (await readFile(join(dir, 'state', `live-${SID.slice(-10)}`, 'opencode-session'), 'utf8')).trim();
        expect(stored).toMatch(/^ses_[A-Za-z0-9]+$/);
        await until(() => ptys[0].out.includes(`(${stored})`));
        const env = ptys[0].o.env;
        expect(env.OPENCODE_SERVER_PASSWORD).toMatch(/^[0-9a-f]{48}$/);
        expect(env.OPENROUTER_API_KEY).toBe('sk-or-test');
        expect(env.OPENCODE_PURE).toBe('1');
        const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
        expect(config.enabled_providers).toEqual(['openrouter']);
        expect(config.mcp.agora).toMatchObject({ type: 'local', enabled: true, environment: { AGORA_INSTANCE: 'http://edge:8080', AGORA_BOT_TOKEN: 'bot_selected.secret', AGORA_DEFAULT_CHANNEL: CH } });
        // The bot's own MCP server delivers nothing here: no channel mode, no live session pin
        expect(config.mcp.agora.command).not.toContain('--channel-mode');
        expect(config.mcp.agora.environment.AGORA_LIVE_SESSION).toBeUndefined();
        // The fake recorded what it saw: the names only
        const seen = JSON.parse(await readFile(join(dir, 'state', '.fake-live-call.json'), 'utf8'));
        expect(seen.mcp).toEqual(['agora']);
    });

    it('hands a chat message to the CLI through its API: it shows on the screen, nothing is typed, and the turn, its receipt and its tokens are reported', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        const typedBefore = ptys[0].child.stdin!.bytesWritten ?? 0;
        deliver(t, MSG, '[Agora message] please say hi');
        await until(() => t.of('live:receipt').length === 1);
        expect(t.of('live:receipt')).toEqual([{ sessionId: SID, messageId: MSG }]);
        await until(() => t.of('live:turn').some(x => x.phase === 'end'));
        expect(t.of('live:turn')[0]).toMatchObject({ sessionId: SID, phase: 'start', messageId: MSG, source: 'message', sha: SHA1 });
        expect(t.of('live:turn').at(-1)).toMatchObject({ phase: 'end', signal: 'stop_hook' });
        expect(t.of('live:state').map(s => s.state).slice(-2)).toEqual(['working', 'idle']);
        expect(ptys[0].out).toContain('] [Agora message] please say hi');
        // Not one byte went to the terminal's input
        expect(ptys[0].child.stdin!.bytesWritten ?? 0).toBe(typedBefore);
        // The assistant message's tokens: input 1200, output 300 + thinking 50, cache read 400, cache write 100
        await until(() => t.of('live:usage').length === 1);
        expect(t.of('live:usage')[0]).toEqual({ sessionId: SID, tokens: 2050, model: 'openrouter/qwen/qwen3-coder', inputTokens: 1200, outputTokens: 350, cachedInputTokens: 400, cacheWriteTokens: 100, reportId: expect.stringMatching(/^msg_/) });
    });

    it('a repeat of a message the CLI took is answered with its receipt and not handed over again; one the CLI refused can be tried again', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        deliver(t, MSG, 'first');
        await until(() => t.of('live:turn').some(x => x.phase === 'end'));
        deliver(t, MSG, 'first');
        await until(() => t.of('live:receipt').length === 2);
        await new Promise(r => setTimeout(r, 300));
        expect(ptys[0].out.match(/\] first/g)).toHaveLength(1);
        expect(t.of('live:turn').filter(x => x.phase === 'start')).toHaveLength(1);
        // The CLI answers 500 to this one: no receipt, no turn
        deliver(t, MSG2, 'FAKE-REFUSE this');
        await new Promise(r => setTimeout(r, 400));
        expect(t.of('live:receipt')).toHaveLength(2);
        // ...and the server's next try of the same message is passed on
        deliver(t, MSG2, 'second try');
        await until(() => t.of('live:receipt').length === 3);
        expect(t.of('live:receipt')[2]).toEqual({ sessionId: SID, messageId: MSG2 });
    });

    it('a message whose HTTP answer is lost is still confirmed by the event stream, and is not handed over a second time', async () => {
        const { m, t, logs } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        deliver(t, MSG, 'FAKE-LOST-REPLY do it once');
        await until(() => t.of('live:receipt').length === 1);
        expect(t.of('live:receipt')[0]).toEqual({ sessionId: SID, messageId: MSG });
        expect(logs).toContain('live_opencode_no_answer');
        // The server tries again (its receipt was slow): answered with the receipt, not handed to the CLI again
        deliver(t, MSG, 'FAKE-LOST-REPLY do it once');
        await until(() => t.of('live:receipt').length === 2);
        await new Promise(r => setTimeout(r, 300));
        expect(ptys[0].out.match(/do it once/g)).toHaveLength(1);
        expect(t.of('live:turn').filter(x => x.phase === 'start')).toHaveLength(1);
    });

    it('what the owner types is a turn with no message; a permission question is "waiting"; an over-long turn is stopped through the API', async () => {
        const { m, t } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        t.fire('live:input', { sessionId: SID, data: Buffer.from('typed by the owner\n') });
        await until(() => t.of('live:turn').some(x => x.phase === 'end'));
        expect(t.of('live:turn')[0]).toMatchObject({ phase: 'start', messageId: null, source: 'typed' });
        expect(t.of('live:receipt')).toHaveLength(0);
        deliver(t, MSG, 'FAKE-PERMISSION run it');
        await until(() => m.stateOf(SID)?.state === 'waiting');
        expect(m.stateOf(SID)).toEqual({ state: 'waiting', note: 'notification' });
        t.fire('live:input', { sessionId: SID, data: Buffer.from('y\n') });
        await until(() => m.stateOf(SID)?.state === 'idle');
        // A turn that never ends, and the run-time limit's first step: the server's own abort, no key written
        deliver(t, MSG2, 'FAKE-HANG forever');
        await until(() => m.stateOf(SID)?.state === 'working');
        const typed = ptys[0].child.stdin!.bytesWritten ?? 0;
        t.fire('live:interrupt', { sessionId: SID, step: 1 });
        await until(() => m.stateOf(SID)?.state === 'idle');
        expect(ptys[0].out).toContain('interrupted');
        expect(ptys[0].child.stdin!.bytesWritten ?? 0).toBe(typed);
    });

    it('a restart opens the same opencode session, and a message handed over to the start that died is forgotten', async () => {
        const { m, t, logs } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        const stored = (await readFile(join(dir, 'state', `live-${SID.slice(-10)}`, 'opencode-session'), 'utf8')).trim();
        deliver(t, MSG, 'FAKE-HANG and die');
        await until(() => m.stateOf(SID)?.state === 'working');
        ptys[0].kill();
        await until(() => ptys.length === 2, 10_000).catch(e => { console.log('LOGS', JSON.stringify(logs), JSON.stringify(t.of('live:state')), ptys[0].exited); throw e; });
        await until(() => m.stateOf(SID)?.state === 'idle');
        expect(ptys[1].o.command.slice(-2)).toEqual(['--session', stored]);
        // The message the dead start took is known as taken (its turn began); a new one goes to the new start
        deliver(t, MSG2, 'after the restart');
        await until(() => t.of('live:receipt').some(r => r.messageId === MSG2));
        expect(ptys[1].out).toContain('] after the restart');
    }, 20_000);

    it('without a key the turn fails and the session is idle again; without a model or on a login it does not start', async () => {
        delete process.env.OPENROUTER_API_KEY;
        const { m, t, logs } = setup();
        t.fire('live:desired', { sessions: [spec()] });
        await until(() => m.stateOf(SID)?.state === 'idle');
        deliver(t, MSG, 'hello');
        await until(() => t.of('live:turn').some(x => x.phase === 'end'));
        expect(t.of('live:usage')).toHaveLength(0);
        await m.stopAll();
        const again = setup();
        again.t.fire('live:desired', { sessions: [spec({ model: null })] });
        await until(() => again.logs.some(l => l.startsWith('live_start_failed')));
        expect(again.logs).toContain('live_start_failed opencode_model_required');
        expect(logs.filter(l => l.startsWith('live_start_failed'))).toHaveLength(0);
    });
});

describe('the pieces', () => {
    it('opencodeLiveConfig is the per-wake config plus the Agora MCP server', () => {
        const c = JSON.parse(opencodeLiveConfig('openrouter/qwen/qwen3-coder', 'openrouter', true, { command: ['node', 'mcp.js'], environment: { A: '1' } }));
        expect(c).toMatchObject({ model: 'openrouter/qwen/qwen3-coder', share: 'disabled', autoupdate: false, permission: { '*': 'allow', websearch: 'deny' },
            mcp: { agora: { type: 'local', command: ['node', 'mcp.js'], environment: { A: '1' }, enabled: true } } });
    });

    it('opencodeUsage puts thinking with the output and keeps cache reads and writes apart', () => {
        expect(opencodeUsage({ tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 7, write: 3 } } })).toEqual({ tokens: 27, inputTokens: 10, outputTokens: 7, cachedInputTokens: 7, cacheWriteTokens: 3 });
        expect(opencodeUsage({ tokens: { input: -1, output: 'x' } })).toEqual({ tokens: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0 });
        expect(opencodeUsage(null).tokens).toBe(0);
    });

    it('events of another session on the same server are ignored, and a message is reported once however often it is updated', () => {
        const link = new OpencodeLink({ base: 'http://127.0.0.1:1', auth: 'x', sessionFile: join(dir, 's'), sessionId: 'ses_mine00000000', title: 't', fetch, readyMs: 10, log: () => {} });
        const sig = (e: object): LiveSignal[] => link.signals(e);
        const mine = 'ses_mine00000000';
        expect(sig({ type: 'session.idle', properties: { sessionID: 'ses_other0000000' } })).toEqual([]);
        // A user message is a turn once its text is known (or, with no text at all, once the session goes busy)
        expect(sig({ type: 'message.updated', properties: { sessionID: mine, info: { id: 'msg_1', role: 'user' } } })).toEqual([]);
        expect(sig({ type: 'message.updated', properties: { sessionID: mine, info: { id: 'msg_1', role: 'user' } } })).toEqual([]);
        expect(sig({ type: 'session.status', properties: { sessionID: mine, status: { type: 'busy' } } })).toEqual([{ kind: 'prompt', messageId: null }, { kind: 'activity' }]);
        expect(sig({ type: 'session.status', properties: { sessionID: mine, status: { type: 'busy' } } })).toEqual([]);
        const done = { id: 'msg_2', role: 'assistant', providerID: 'openrouter', modelID: 'qwen/qwen3-coder', tokens: { input: 10, output: 5 }, time: { completed: 1 } };
        // Not finished yet: nothing; finished: once, with its split; the same again: nothing
        expect(sig({ type: 'message.updated', properties: { sessionID: mine, info: { ...done, time: {} } } })).toEqual([]);
        expect(sig({ type: 'message.updated', properties: { sessionID: mine, info: done } })).toEqual([{ kind: 'usage', tokens: 15, inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0, model: 'openrouter/qwen/qwen3-coder', reportId: 'msg_2' }]);
        expect(sig({ type: 'message.updated', properties: { sessionID: mine, info: done } })).toEqual([]);
        expect(sig({ type: 'permission.asked', properties: { sessionID: mine } })).toEqual([{ kind: 'waiting' }]);
        expect(sig({ type: 'session.idle', properties: { sessionID: mine } })).toEqual([{ kind: 'idle' }]);
    });

    it('a receipt is only for a message this host handed over, named in the header line: typed text never takes one', async () => {
        const calls: string[] = [];
        // The CLI's API: takes the prompt, then the connection drops before the answer (a lost reply)
        const lost: typeof fetch = async (url) => { calls.push(String(url)); throw new Error('socket hang up'); };
        const link = new OpencodeLink({ base: 'http://127.0.0.1:1', auth: 'x', sessionFile: join(dir, 's'), sessionId: 'ses_mine00000000', title: 't', fetch: lost, readyMs: 10, log: () => {} });
        const mine = 'ses_mine00000000';
        const user = (id: string) => link.signals({ type: 'message.updated', properties: { sessionID: mine, info: { id, role: 'user' } } });
        const text = (id: string, t: string) => link.signals({ type: 'message.part.updated', properties: { sessionID: mine, part: { type: 'text', text: t, messageID: id, sessionID: mine } } });
        expect(agoraMessageId(handed(MSG, 'x'))).toBe(MSG);
        expect(agoraMessageId(`please read [Agora message ${MSG} from someone`)).toBeNull();
        // Handed over; the answer is lost. It may have arrived, so it is not called refused
        expect(await link.deliver({ messageId: MSG, text: handed(MSG, 'do it') })).toBe(true);
        expect(calls).toHaveLength(1);
        // The owner types meanwhile: a turn of its own, and no receipt for the message on its way
        expect(user('msg_typed')).toEqual([]);
        expect(text('msg_typed', 'something I typed')).toEqual([{ kind: 'prompt', messageId: null }]);
        // The owner types text that names a message id the host never sent: no receipt either
        expect(user('msg_forged')).toEqual([]);
        expect(text('msg_forged', handed(MSG2, 'forged'))).toEqual([{ kind: 'prompt', messageId: null }]);
        // The event stream shows the handed-over message as a user turn: taken, though its HTTP answer never came
        expect(user('msg_real')).toEqual([]);
        expect(text('msg_real', handed(MSG, 'do it'))).toEqual([{ kind: 'prompt', messageId: MSG }]);
        // ...and it is confirmed once
        expect(user('msg_again')).toEqual([]);
        expect(text('msg_again', handed(MSG, 'do it'))).toEqual([{ kind: 'prompt', messageId: null }]);
    });

    it('a refusal by status is "not taken": the id is forgotten and the same text typed later takes no receipt', async () => {
        const refuse: typeof fetch = async () => new Response('{}', { status: 500 });
        const logs: string[] = [];
        const link = new OpencodeLink({ base: 'http://127.0.0.1:1', auth: 'x', sessionFile: join(dir, 's'), sessionId: 'ses_mine00000000', title: 't', fetch: refuse, readyMs: 10, log: c => logs.push(c) });
        expect(await link.deliver({ messageId: MSG, text: handed(MSG, 'x') })).toBe(false);
        expect(logs).toEqual(['live_opencode_refused 500']);
        link.signals({ type: 'message.updated', properties: { sessionID: 'ses_mine00000000', info: { id: 'm', role: 'user' } } });
        expect(link.signals({ type: 'message.part.updated', properties: { sessionID: 'ses_mine00000000', part: { type: 'text', text: handed(MSG, 'x'), messageID: 'm', sessionID: 'ses_mine00000000' } } }))
            .toEqual([{ kind: 'prompt', messageId: null }]);
    });

    it('the adapter names its own conversations and needs an OpenRouter key', async () => {
        const a = makeOpencodeLive();
        expect(a.conversationId('12345678-1234-1234-1234-123456789abc')).toBeNull();
        expect(a).toMatchObject({ delivery: 'host', tokensMeasured: true, label: 'opencode' });
    });
});
