import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Config, LocalProfile } from './config.js';
import { childEnv, repoFreePath } from './adapters.js';
import { BOX_ADAPTERS } from './box-adapters.js';
import { inBox } from './box.js';
import { opencodeLive } from './live-opencode.js';

/**
 * Live terminal mode, per harness (docs/planning/live-harnesses.md). live-terminal.ts keeps one
 * interactive CLI per live session in a pseudo-terminal and relays its screen; everything that
 * differs between CLIs is here, behind LiveAdapter:
 *
 *  - launch: the command in the terminal, its environment and the files it reads, written so that no
 *    start-up dialog blocks;
 *  - delivery: how a chat message reaches the running CLI WITHOUT being typed into its terminal.
 *    'mcp': agora-mcp in the CLI pushes it (Claude Code Channels) and this host does nothing.
 *    'host': the server hands the message to this host, which passes it to the CLI's own API;
 *  - state: how the CLI says it started, took a prompt, is working, waits for the owner, and went
 *    idle. Never read off the screen;
 *  - token use, where the CLI reports it.
 *
 * A harness that is not in LIVE_ADAPTERS has no live terminal mode: the server refuses the setting
 * and the host refuses to start one, each naming the harness.
 */

export interface LiveSpec {
    sessionId: string; channelId: string; channelName: string; botId: string; conversation: string | null; profile: string;
    cols: number; rows: number; model?: string | null; effort?: string | null;
}

export interface LaunchPlan { command: string[]; env: NodeJS.ProcessEnv; cwd: string; branchCwd: string }


/** What an adapter is given to start one session's CLI. */
export interface LiveContext {
    config: Config;
    local: LocalProfile;
    spec: LiveSpec;
    /** The bot token of the session's agent (for the CLI's own Agora MCP server) */
    token: string;
    /** The session's worktree */
    cwd: string;
    /** A private folder for this session's files, in the profile's state directory (mode 0700) */
    dir: string;
    /** The Unix socket the host listens on for this session's hook events */
    hookPath: string;
    hookCommand?: string;
    /** Continue the session's conversation (it has started before) instead of beginning it */
    resume: boolean;
    /** The host's log: a fixed code and at most a number. Never a secret, a URL or text from the CLI. */
    log?(code: string): void;
}

/**
 * What a CLI reports about itself. The manager turns these into the session's state, its turn
 * records and its receipts, the same way for every harness.
 */
export type LiveSignal =
    /** The CLI is up and can take a prompt */
    | { kind: 'started' }
    /** A turn began. `messageId`: the Agora message it began from; null when the owner typed it */
    | { kind: 'prompt'; messageId: string | null }
    /** The CLI is working with no prompt reported before it (or went on after waiting) */
    | { kind: 'activity' }
    /** A dialog needs the owner */
    | { kind: 'waiting' }
    /** The turn is over and the CLI is idle */
    | { kind: 'idle' }
    /**
     * Tokens used since the last report (only from an adapter with `tokensMeasured`). `tokens` is the
     * total; the split and the model are given when the CLI reports them, in the terms the price
     * table uses (src/lib/model-prices.ts `TokenUsage`): input neither read from nor written to the
     * prompt cache, everything the model produced, cache reads, cache writes.
     */
    | { kind: 'usage'; tokens: number; model?: string; inputTokens?: number; outputTokens?: number; cachedInputTokens?: number; cacheWriteTokens?: number; /** Stable id of what is reported, so the server books a repeat once */ reportId?: string };

/** A chat message handed to the host for a `delivery: 'host'` adapter. */
export interface LiveMessage {
    messageId: string;
    /** The text the CLI gets as its user turn (the server wrote it; it names the author and the channel) */
    text: string;
}

/**
 * One start of a session's CLI: what runs in the terminal, and what belongs to that start alone (a
 * port it listens on, a connection to its API, a second process beside it). A new start gets a new one.
 */
export interface LiveStart {
    plan: LaunchPlan;
    /**
     * Watch the running CLI through its own API and report signals, until `alive()` turns false or
     * cleanup() is called. Called once, right after the terminal started.
     */
    watch?(on: (signal: LiveSignal) => void, alive: () => boolean): void;
    /** Hand one message to the CLI (`delivery: 'host'`). True: the CLI accepted it. Nothing is typed. */
    deliver?(message: LiveMessage): Promise<boolean>;
    /**
     * Stop the turn in flight through the CLI's own API. True: done, and no key is written to the
     * terminal for this step. Absent or false: Escape or Ctrl-C is written, as for Claude Code.
     */
    interrupt?(step: number): Promise<boolean>;
    /** End what this start opened (connections, timers, a second process). Called when its terminal exits and when the session stops. */
    cleanup?(): void | Promise<void>;
}

export interface LiveAdapter {
    /** The harness's name, for messages */
    label: string;
    delivery: 'mcp' | 'host';
    /** Token use is reported per turn */
    tokensMeasured: boolean;
    /**
     * The conversation id the server holds for the session, as this CLI takes it, or null when it
     * is not one of this CLI's (each has its own form: a UUID for Claude Code, `ses_...` for
     * opencode). A CLI that names its conversations itself returns null and keeps its own.
     */
    conversationId(value: string | null): string | null;
    /** Write the session's files and say what runs in the terminal. */
    prepare(ctx: LiveContext): Promise<LiveStart>;
    /** A hook event the CLI sent to the session's hook socket, as signals. */
    hookSignals?(event: unknown, payload: any): LiveSignal[];
    /** Does this start-up output say the CLI will not take pushed messages? */
    startupRefused?(output: string): boolean;
}

// ─── Claude Code ───

export const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'Notification', 'Stop', 'SessionEnd'] as const;
export type HookEvent = typeof HOOK_EVENTS[number];
/** The wrapper box/Dockerfile installs (root-owned); it never fails the CLI */
export const HOOK_COMMAND = '/opt/agora/agora-live-hook';
/** How much of each start's output is searched for the CLI's refusal of the Channel */
export const REFUSAL_SCAN_BYTES = 64 * 1024;
/** ...and for how long after the CLI said it started (its SessionStart hook): the refusal is printed at start-up, and what a session shows later (a resumed conversation, a file) may quote it */
export const REFUSAL_SCAN_AFTER_START_MS = 5_000;
const ANSI = /\x1b\[[0-?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]/g;
/**
 * Does this start-up output hold Claude Code's refusal of a development Channel? Escape sequences and all
 * white space are taken out first: a terminal UI may draw the gaps between words by moving the cursor.
 */
export function channelRefused(output: string): boolean {
    const text = output.replace(ANSI, '').replace(/[\s\x00-\x1f]+/g, '').toLowerCase();
    return text.includes('channelsarenotcurrentlyavailable') || text.includes('--dangerously-load-development-channelsignored');
}
/**
 * The environment of a live terminal's CLI, changed in place from the one a headless run gets: the
 * switches that turn Claude Code's feature flags off are removed (Channels need the flags), the narrower
 * ones are set instead (box-adapters.ts `live` says why).
 */
export function liveChildEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const live = BOX_ADAPTERS.claude.live;
    for (const name of live.unset) delete env[name];
    return Object.assign(env, live.env);
}

/** The Claude Code settings file that wires the hooks (hooks only; no permission or model settings). */
export function hookSettings(hookCommand = HOOK_COMMAND): object {
    return {
        hooks: Object.fromEntries(HOOK_EVENTS.map(e => [e, [{ hooks: [{ type: 'command', command: `${hookCommand} ${e}`, timeout: 5 }] }]])),
        // Unattended start: the bypass-permissions confirmation is the box's decision, not the owner's per start
        skipDangerousModePermissionPrompt: true,
    };
}

/**
 * Mark the session's worktree as trusted in the CLI's own configuration, so the "do you trust this folder"
 * question is not asked at an unattended start. It only merges one key into `<state dir>/.claude.json`
 * (the file the login also lives in) and leaves the file alone when it cannot be read as an object.
 * Whether the real CLI honours it is one of the things only a real login can prove.
 */
export async function trustFolder(stateDir: string, cwd: string): Promise<void> {
    const lock = join(stateDir, '.claude.json.agora-lock');
    // One writer at a time among our own sessions (the CLI does not take this lock, so the window is kept short: read, merge, rename)
    for (let tries = 0; ; tries++) {
        try { await writeFile(lock, String(process.pid), { flag: 'wx', mode: 0o600 }); break; } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return;
            const age = Date.now() - (await stat(lock).then(x => x.mtimeMs, () => Date.now()));
            if (age > 10_000) await unlink(lock).catch(() => {});
            else if (tries > 50) return;
            else await new Promise(r => setTimeout(r, 100));
        }
    }
    try { await mergeTrust(stateDir, cwd); } finally { await unlink(lock).catch(() => {}); }
}

async function mergeTrust(stateDir: string, cwd: string): Promise<void> {
    const file = join(stateDir, '.claude.json');
    let data: Record<string, any> = {};
    try { data = JSON.parse(await readFile(file, 'utf8')); } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const projects = data.projects && typeof data.projects === 'object' && !Array.isArray(data.projects) ? data.projects : {};
    const current = projects[cwd] && typeof projects[cwd] === 'object' ? projects[cwd] : {};
    if (current.hasTrustDialogAccepted === true) return;
    data.projects = { ...projects, [cwd]: { ...current, hasTrustDialogAccepted: true } };
    const tmp = `${file}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(data), { mode: 0o600 });
    await rename(tmp, file);
}

/** `message_id` of a prompt that arrived as an Agora Channel push; null for anything else (typed text). */
export function channelMessageId(prompt: unknown): string | null {
    if (typeof prompt !== 'string') return null;
    const m = /^\s*<channel source="agora"[^>]*?\smessage_id="([0-9A-HJKMNP-TV-Z]{26})"/.exec(prompt.slice(0, 4000));
    return m ? m[1] : null;
}


const CLAUDE_CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Claude Code's hook events as the signals every harness reports. */
export function claudeHookSignals(event: unknown, payload: any): LiveSignal[] {
    switch (event) {
        case 'SessionStart': return [{ kind: 'started' }];
        // A prompt that arrived as an Agora Channel push names its message; anything else was typed
        case 'UserPromptSubmit': return [{ kind: 'prompt', messageId: channelMessageId(payload?.prompt) }];
        case 'PreToolUse': return [{ kind: 'activity' }];
        // Only a dialog that needs the owner counts; the idle reminder does not
        case 'Notification': return payload?.notification_type === 'permission_prompt' || payload?.notification_type === 'elicitation_dialog' ? [{ kind: 'waiting' }] : [];
        // (A Stop with no turn open proves nothing: the CLI fires it at start-up, on a resume and after a slash command.)
        case 'Stop': return [{ kind: 'idle' }];
        default: return [];
    }
}

/**
 * Claude Code: `claude --dangerously-load-development-channels server:agora` with the Agora MCP in
 * channel mode, so chat messages reach it as Channel pushes; its hooks report state through
 * box/agora-live-hook; the worktree is marked trusted in its own configuration.
 */
export const claudeLive: LiveAdapter = {
    label: 'Claude Code',
    delivery: 'mcp',
    tokensMeasured: false,
    hookSignals: claudeHookSignals,
    startupRefused: channelRefused,
    conversationId: value => (value && CLAUDE_CONVERSATION.test(value) ? value.toLowerCase() : null),
    async prepare(ctx) {
        const { config, local, spec } = ctx;
        await trustFolder(local.stateDir, ctx.cwd).catch(() => {});
        const mcpFile = join(ctx.dir, 'mcp.json'), settingsFile = join(ctx.dir, 'settings.json');
        // The MCP server in channel mode: pushes arrive as Channel events. The subscription default (--auth subscription)
        // lets only the owner instruct the session; an API-key profile also lets directors.
        const server = { command: config.mcp.executable, args: [config.mcp.entrypoint, '--channel-mode', '--auth', local.auth === 'api_key' ? 'api_key' : 'subscription'] };
        // (the session id is not secret: it pins agora-mcp to this session's deliveries)
        await writeFile(mcpFile, JSON.stringify({ mcpServers: { agora: { ...server, env: { AGORA_LIVE_SESSION: spec.sessionId } } } }), { mode: 0o600 });
        await writeFile(settingsFile, JSON.stringify(hookSettings(ctx.hookCommand)), { mode: 0o600 });
        const env: NodeJS.ProcessEnv = { ...childEnv(local), AGORA_INSTANCE: config.instance, AGORA_BOT_TOKEN: ctx.token, AGORA_DEFAULT_CHANNEL: spec.channelId,
            // agora-mcp in this CLI pushes only what the server delivers to THIS session (agora-mcp/src/channel.ts)
            AGORA_LIVE_SESSION: spec.sessionId,
            AGORA_LIVE_HOOK_SOCK: ctx.hookPath, TERM: 'xterm-256color', COLORTERM: 'truecolor' };
        await repoFreePath(env, [ctx.cwd, local.workdir]);
        const box = inBox() ? BOX_ADAPTERS.claude : null;
        // Channels need Claude Code's feature flags: the box's quiet switches that turn those off are taken
        // out again for this CLI only, whoever set them (box-adapters.ts `live`)
        liveChildEnv(env);
        const conversation = spec.conversation;
        const command = [local.executable,
            ...(box ? [...box.yeet.args, ...box.yeet.noOpenWeb, ...box.quiet.args] : []),
            '--strict-mcp-config', '--mcp-config', mcpFile, '--settings', settingsFile,
            '--dangerously-load-development-channels', 'server:agora',
            ...(spec.model ? ['--model', spec.model] : []),
            ...(spec.effort ? ['--effort', spec.effort] : []),
            ...(conversation ? [ctx.resume ? '--resume' : '--session-id', conversation] : [])];
        return { plan: { command, env, cwd: ctx.cwd, branchCwd: ctx.cwd } };
    },
};

// ─── The registry ───

/** The harnesses that have a live terminal mode. src/lib/boxes/adapters.ts (`live`) is its twin on the server. */
export const LIVE_ADAPTERS: Readonly<Record<string, LiveAdapter>> = {
    claude: claudeLive,
    opencode: opencodeLive,
};

export function liveAdapterFor(adapter: string): LiveAdapter | null {
    return Object.prototype.hasOwnProperty.call(LIVE_ADAPTERS, adapter) ? LIVE_ADAPTERS[adapter] : null;
}
