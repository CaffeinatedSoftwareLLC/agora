#!/usr/bin/env node
// A fake Gemini CLI for the box test image (box/Dockerfile, target "test"): `gemini --acp
// [--policy <file>]`, as agora-host drives it over the Agent Client Protocol (acp/session.ts),
// just enough for one turn. Installed as /opt/agora/fake/gemini.mjs and linked as
// /opt/agora/bin/gemini. `--version` answers like the pinned CLI.
//
// It behaves as the real one's documentation says (google-gemini/gemini-cli v0.72.0):
// - it offers three sign-in methods and only "gemini-api-key" works, and only with GEMINI_API_KEY
//   in its environment (a box never hosts a Google account login);
// - without GEMINI_CLI_TRUST_WORKSPACE=true it is in "safe mode": no MCP server, so no Agora
//   tools and no reply;
// - its policy file decides each tool call: a tool under a "deny" rule is never called, one under
//   an "allow" rule runs without asking, anything else asks the client. A turn tries a shell
//   command, a local search, Google Search and a web fetch. A permission request carries the call's
//   ID, title and kind and no tool name, as the real one's does.
//
// Every call records its arguments, the names (never values) of its environment variables, the
// policy file's text and the answers it got in <GEMINI_CLI_HOME>/.fake-last-call.json, so
// isolation tests can check what the CLI saw.
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const VERSION = '0.72.0';
const args = process.argv.slice(2);
const stateDir = process.env.GEMINI_CLI_HOME || null;
const policyAt = args.indexOf('--policy');
const policyText = policyAt >= 0 ? (() => { try { return readFileSync(args[policyAt + 1], 'utf8'); } catch { return null; } })() : null;
const seen = { cli: 'gemini', args, envNames: Object.keys(process.env).sort(), cwd: process.cwd(), policy: policyText, calls: [], answers: [] };

function record() {
    if (!stateDir) return;
    try { mkdirSync(stateDir, { recursive: true }); writeFileSync(join(stateDir, '.fake-last-call.json'), JSON.stringify(seen)); }
    catch { /* read-only or missing state dir: nothing to record */ }
}
record();

/** The policy file's rules, highest priority first: [[rule]] blocks of `key = <JSON value>` lines. */
function policyRules(text) {
    if (!text) return [];
    return text.split('[[rule]]').slice(1).map(block => {
        const rule = {};
        for (const line of block.split('\n')) {
            const m = /^\s*([A-Za-z]+)\s*=\s*(.+)$/.exec(line);
            if (m) { try { rule[m[1]] = JSON.parse(m[2]); } catch { /* not a value this fake reads */ } }
        }
        return rule;
    }).sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0));
}
/** "allow", "deny" or "ask" for a built-in tool, as the first matching rule says. */
function decide(tool) {
    for (const r of policyRules(policyText)) {
        if (r.mcpName || r.commandPrefix) continue;
        const names = Array.isArray(r.toolName) ? r.toolName : [r.toolName];
        if (names.includes(tool) || names.includes('*')) return r.decision === 'allow' ? 'allow' : r.decision === 'deny' ? 'deny' : 'ask';
    }
    return 'ask';
}

if (args[0] === '--version') { console.log(VERSION); process.exit(0); }
if (!args.includes('--acp')) { console.error('fake gemini: unsupported arguments'); process.exit(2); }

const send = message => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, error) => send({ jsonrpc: '2.0', id, error });
const update = (sessionId, u) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: u } });
let nextId = 1000;
const waiting = new Map();
const ask = (method, params) => new Promise(resolve => { const id = nextId++; waiting.set(id, resolve); send({ jsonrpc: '2.0', id, method, params }); });
const sessions = new Map();
let authenticated = false;
const trusted = process.env.GEMINI_CLI_TRUST_WORKSPACE === 'true';

/** What a real agent does with its Agora tools: one reply in the wake's channel. */
async function postReply(env) {
    const { AGORA_INSTANCE: instance, AGORA_BOT_TOKEN: token, AGORA_DEFAULT_CHANNEL: channel } = env;
    if (!instance || !token || !channel) return;
    try {
        const res = await fetch(new URL(`/channels/${channel}/messages`, instance), {
            method: 'POST', headers: { Authorization: `Bot ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ content: 'fake-gemini reply' }), signal: AbortSignal.timeout(10000),
        });
        await res.body?.cancel();
    } catch { /* the turn still succeeds; the test looks at the message */ }
}

async function prompt(id, { sessionId }) {
    const session = sessions.get(sessionId);
    if (!session) return fail(id, { code: -32602, message: 'Unknown session' });
    if (!authenticated) return fail(id, { code: -32000, message: 'Authentication required' });
    const calls = [
        { tool: 'run_shell_command', kind: 'execute', title: 'git status', rawInput: { command: 'git status' } },
        { tool: 'grep_search', kind: 'search', title: 'Searching for "agora" in the workspace', rawInput: { pattern: 'agora' } },
        { tool: 'google_web_search', kind: 'search', title: 'Searching the web for: "agora"', rawInput: { query: 'agora' } },
        { tool: 'web_fetch', kind: 'fetch', title: 'Fetching https://example.com/', rawInput: { prompt: 'https://example.com/' } },
    ];
    for (const [n, c] of calls.entries()) {
        const decision = decide(c.tool);
        // A denied tool is not offered to the model: it is never called
        if (decision === 'deny') { seen.calls.push({ tool: c.tool, outcome: 'denied' }); record(); continue; }
        // As the real CLI builds it: the tool's name, a dash and a number. The request below carries no tool name.
        const toolCallId = `${c.tool}-${Date.now()}-${n}`;
        update(sessionId, { sessionUpdate: 'tool_call', toolCallId, title: c.title, kind: c.kind, status: 'pending', rawInput: c.rawInput });
        let ran = decision === 'allow', outcome = 'auto';
        if (decision === 'ask') {
            const answer = await ask('session/request_permission', { sessionId, toolCall: { toolCallId, title: c.title, kind: c.kind },
                options: [{ optionId: 'proceed_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'proceed_always', name: 'Always', kind: 'allow_always' },
                    { optionId: 'cancel', name: 'Reject', kind: 'reject_once' }] });
            const chosen = answer?.outcome?.optionId ?? answer?.outcome?.outcome ?? null;
            seen.answers.push(chosen); ran = chosen === 'proceed_once'; outcome = `asked:${chosen}`;
        }
        seen.calls.push({ tool: c.tool, outcome }); record();
        update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId, status: ran ? 'completed' : 'failed' });
    }
    // Safe mode connects to no MCP server: the agent has no Agora tools to answer with
    if (trusted) await postReply(session.env);
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `{"summary":"fake gemini turn${trusted ? '' : ' (safe mode: no Agora tools)'}"}` } });
    reply(id, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } });
}

createInterface({ input: process.stdin }).on('line', line => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message.method) { waiting.get(message.id)?.(message.result ?? message.error); waiting.delete(message.id); return; }
    const { id, method, params } = message;
    switch (method) {
        case 'initialize':
            return reply(id, { protocolVersion: 1, agentCapabilities: { loadSession: true },
                authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }, { id: 'gemini-api-key', name: 'Use Gemini API key' }, { id: 'vertex-ai', name: 'Vertex AI' }],
                agentInfo: { name: 'gemini-cli', title: 'Gemini CLI', version: VERSION } });
        case 'authenticate':
            seen.authMethod = params?.methodId ?? null; record();
            if (params?.methodId !== 'gemini-api-key') return fail(id, { code: -32000, message: 'This fake signs in with a Gemini API key only' });
            if (!process.env.GEMINI_API_KEY) return fail(id, { code: -32000, message: 'GEMINI_API_KEY is not set' });
            authenticated = true;
            return reply(id, {});
        case 'session/new': case 'session/load': {
            const sessionId = method === 'session/new' ? randomUUID() : params?.sessionId;
            const env = Object.fromEntries((params?.mcpServers?.[0]?.env ?? []).map(e => [e.name, e.value]));
            sessions.set(sessionId, { env });
            const models = { availableModels: [{ modelId: 'auto', name: 'Auto' }, { modelId: 'gemini-flash', name: 'Gemini Flash' }], currentModelId: 'auto' };
            return reply(id, method === 'session/new' ? { sessionId, models } : { models });
        }
        case 'session/set_model': case 'session/set_mode': return reply(id, {});
        case 'session/prompt': return void prompt(id, params ?? {});
        case 'session/cancel': return;
        default:
            if (id !== undefined) fail(id, { code: -32601, message: `Method not found: ${method}` });
    }
});
