#!/usr/bin/env node
// A fake of opencode's terminal UI for the box test image and for agora-host's tests: what
// `opencode --port <n>` is to agora-host in live terminal mode (agora-host/src/live-opencode.ts).
// The real opencode 1.18.34 started in a terminal is a terminal UI and an HTTP server on the given
// port; this is that server, with the handful of endpoints and events the host uses, and a few
// lines printed to the terminal in place of the UI. box/fake/fake-acp.mjs hands over to it when
// it is started as `opencode` with `--port`.
//
// The shapes below were read off the real CLI in a container on 2026-12-05:
//   - basic auth, user `opencode`, password OPENCODE_SERVER_PASSWORD (401 without);
//   - POST /session → { id: "ses_..." }; GET /session/<id>; GET /session/status;
//   - POST /tui/select-session { sessionID }: the UI shows that session;
//   - POST /session/<id>/prompt_async { parts: [{ type: "text", text }] } → 204, and then on
//     GET /event (server-sent events, `data: {...}` lines): message.updated (role user),
//     session.status busy, message.updated (role assistant, with tokens), session.status idle,
//     session.idle;
//   - POST /session/<id>/abort stops the turn.
//
// What a prompt does here: it is printed; the "model" answers after FAKE_OPENCODE_TURN_MS
// (default 150). A prompt that contains FAKE-PERMISSION asks for a permission first
// (permission.asked) and goes on when POST /permission/<id>/reply arrives or a line is typed.
// A prompt that contains FAKE-HANG never ends by itself (until an abort); FAKE-REFUSE is answered
// with 500 and not taken; FAKE-LOST-REPLY is taken but its HTTP answer never arrives. Without
// OPENROUTER_API_KEY the turn fails at once (session.error), as the real one does without a key.
// A line typed into the terminal is a prompt the owner typed.
//
// It records its arguments and the NAMES (never values) of its environment variables in
// <state dir>/.fake-live-call.json, where the state dir is the parent of XDG_CONFIG_HOME.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const port = Number(flag('--port'));
const hostname = flag('--hostname') ?? '127.0.0.1';
const password = process.env.OPENCODE_SERVER_PASSWORD ?? '';
const TURN_MS = Number(process.env.FAKE_OPENCODE_TURN_MS ?? 150);
if (!Number.isInteger(port) || port < 1) { console.error('fake opencode: --port is required'); process.exit(2); }

const stateDir = process.env.XDG_CONFIG_HOME ? dirname(process.env.XDG_CONFIG_HOME) : process.cwd();
const dataDir = process.env.XDG_DATA_HOME ?? join(stateDir, 'data');
const sessionsFile = join(dataDir, 'opencode', 'fake-sessions.json');
const loadSessions = () => { try { return JSON.parse(readFileSync(sessionsFile, 'utf8')); } catch { return {}; } };
const saveSessions = s => { mkdirSync(dirname(sessionsFile), { recursive: true }); writeFileSync(sessionsFile, JSON.stringify(s)); };
const sessions = loadSessions();
let config = {};
try { config = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? '{}'); } catch { /* shown below */ }
try {
    // (only where agora-host set the CLI's state folders: never into whatever folder it was started in)
    if (process.env.XDG_CONFIG_HOME && existsSync(stateDir)) writeFileSync(join(stateDir, '.fake-live-call.json'), JSON.stringify({
        args, env: Object.keys(process.env).sort(), model: config.model ?? null, permission: config.permission ?? null,
        mcp: Object.keys(config.mcp ?? {}), mcpEnv: Object.keys(config.mcp?.agora?.environment ?? {}).sort(),
    }));
} catch { /* a read-only state dir: nothing recorded */ }

const id = prefix => `${prefix}_${randomBytes(13).toString('hex')}`;
const say = line => process.stdout.write(`${line}\r\n`);
const clients = new Set();
const emit = (type, properties) => { const line = `data: ${JSON.stringify({ id: id('evt'), type, properties })}\n\n`; for (const c of clients) c.write(line); };

let shown = flag('--session') ?? null;
if (shown && !sessions[shown]) { say(`fake opencode: session ${shown} not found`); shown = null; }
const turns = new Map(); // sessionID → { timer, permission }

function endTurn(sessionID, how) {
    const t = turns.get(sessionID);
    if (!t) return;
    clearTimeout(t.timer);
    turns.delete(sessionID);
    if (how === 'answer') {
        const tokens = { input: 1200, output: 300, reasoning: 50, cache: { read: 400, write: 100 } };
        emit('message.updated', { sessionID, info: { id: id('msg'), role: 'assistant', sessionID, parentID: t.userMessage, providerID: 'openrouter',
            modelID: String(config.model ?? 'openrouter/fake').replace(/^openrouter\//, ''), cost: 0.0012, tokens, time: { created: Date.now() - 5, completed: Date.now() } } });
        say('assistant: done');
    } else if (how === 'error') emit('session.error', { sessionID, error: { name: 'UnknownError', data: { message: 'No API key for provider openrouter' } } });
    else say('interrupted');
    emit('session.status', { sessionID, status: { type: 'idle' } });
    emit('session.idle', { sessionID });
}

function prompt(sessionID, text) {
    const userMessage = id('msg');
    emit('message.updated', { sessionID, info: { id: userMessage, role: 'user', sessionID, time: { created: Date.now() } } });
    emit('message.part.updated', { sessionID, part: { type: 'text', text, messageID: userMessage, sessionID, id: id('prt') }, time: Date.now() });
    emit('session.status', { sessionID, status: { type: 'busy' } });
    say(`user: ${text.replace(/[\x00-\x1f]+/g, ' ')}`);
    const t = { userMessage, timer: null, permission: null };
    turns.set(sessionID, t);
    const finish = () => { if (!/FAKE-HANG/.test(text)) t.timer = setTimeout(() => endTurn(sessionID, 'answer'), TURN_MS); };
    if (!process.env.OPENROUTER_API_KEY) { t.timer = setTimeout(() => endTurn(sessionID, 'error'), 20); return; }
    if (/FAKE-PERMISSION/.test(text)) {
        t.permission = { id: id('per'), go: finish };
        emit('permission.asked', { sessionID, id: t.permission.id, permission: 'bash', patterns: ['echo hi'] });
        say('permission: allow `echo hi`? (y)');
    } else finish();
}

function answerPermission(sessionID) {
    const t = turns.get(sessionID);
    if (!t?.permission) return false;
    const p = t.permission; t.permission = null;
    emit('permission.replied', { sessionID, requestID: p.id, reply: 'once' });
    p.go();
    return true;
}

const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const send = (code, body) => { res.writeHead(code, body === undefined ? {} : { 'content-type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)); };
    if (password && req.headers.authorization !== `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`) return send(401, { error: 'unauthorized' });
    let raw = '';
    req.on('data', d => { raw += d; if (raw.length > 1 << 20) req.destroy(); });
    req.on('end', () => {
        let body = {};
        try { body = raw ? JSON.parse(raw) : {}; } catch { return send(400, { error: 'bad json' }); }
        const m = url.pathname.match(/^\/session\/(ses_[A-Za-z0-9]+)(\/[a-z_]+)?$/);
        if (req.method === 'GET' && url.pathname === '/event') {
            res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
            clients.add(res);
            res.on('close', () => clients.delete(res));
            res.write(`data: ${JSON.stringify({ id: id('evt'), type: 'server.connected', properties: {} })}\n\n`);
            return;
        }
        if (req.method === 'GET' && url.pathname === '/session/status') return send(200, Object.fromEntries([...turns.keys()].map(k => [k, { type: 'busy' }])));
        if (req.method === 'GET' && url.pathname === '/session') return send(200, Object.values(sessions));
        if (req.method === 'POST' && url.pathname === '/session') {
            const s = { id: id('ses'), title: typeof body.title === 'string' ? body.title : 'session', directory: process.cwd(), version: '1.18.34' };
            sessions[s.id] = s; saveSessions(sessions);
            return send(200, s);
        }
        if (req.method === 'POST' && url.pathname === '/tui/select-session') {
            if (!sessions[body.sessionID]) return send(404, { error: 'not found' });
            shown = body.sessionID; say(`session: ${sessions[shown].title} (${shown})`);
            emit('tui.session.select', { sessionID: shown });
            return send(200, true);
        }
        const per = url.pathname.match(/^\/permission\/(per_[A-Za-z0-9]+)\/reply$/);
        if (req.method === 'POST' && per) {
            for (const [sid, t] of turns) if (t.permission?.id === per[1]) { answerPermission(sid); return send(200, true); }
            return send(404, { error: 'not found' });
        }
        if (m && !sessions[m[1]]) return send(404, { error: 'not found' });
        if (m && req.method === 'GET' && !m[2]) return send(200, sessions[m[1]]);
        if (m && req.method === 'POST' && m[2] === '/prompt_async') {
            const text = Array.isArray(body.parts) ? body.parts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n') : '';
            if (!text) return send(400, { error: 'no text' });
            if (/FAKE-REFUSE/.test(text)) return send(500, { error: 'refused' });
            // FAKE-LOST-REPLY: the prompt is taken, the HTTP answer never arrives
            if (/FAKE-LOST-REPLY/.test(text)) req.socket.destroy(); else send(204);
            return prompt(m[1], text);
        }
        if (m && req.method === 'POST' && m[2] === '/abort') { endTurn(m[1], 'abort'); return send(200, true); }
        return send(404, { error: 'not found' });
    });
});
server.listen(port, hostname, () => {
    say(`fake opencode 1.18.34 (terminal UI), server on ${hostname}:${port}${shown ? `, session ${shown}` : ''}`);
    if (!process.env.OPENROUTER_API_KEY) say('No provider selected');
});
server.on('error', err => { console.error(`fake opencode: ${err.message}`); process.exit(1); });

// What the owner types: a prompt in the session on the screen, or the answer to a permission
createInterface({ input: process.stdin }).on('line', line => {
    const text = line.trim();
    if (!text) return;
    if (text === '/exit') process.exit(0);
    if (shown && answerPermission(shown)) return;
    if (!shown) { const s = { id: id('ses'), title: 'typed', directory: process.cwd(), version: '1.18.34' }; sessions[s.id] = s; saveSessions(sessions); shown = s.id; }
    prompt(shown, text);
});
process.on('SIGTERM', () => process.exit(0));
process.on('SIGHUP', () => process.exit(0));
