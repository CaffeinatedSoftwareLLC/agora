import { existsSync } from 'node:fs';
import { mkdir, realpath } from 'node:fs/promises';
import { join, posix, win32 } from 'node:path';
import type { LocalProfile } from './config.js';
import { opencodeProvider, OPENROUTER_ADAPTERS } from './terms.js';
import { ompDirs } from './acp/omp.js';
import { inBox, proxyVars } from './box.js';
import { boxAdapter } from './box-adapters.js';

const STATE_DIR_ENV = { codex: 'CODEX_HOME', claude: 'CLAUDE_CONFIG_DIR', gemini: 'GEMINI_CLI_HOME' } as const;
/** opencode keeps its config, logins, sessions and caches in the XDG directories, on every OS. */
const OPENCODE_DIRS = { XDG_CONFIG_HOME: 'config', XDG_DATA_HOME: 'data', XDG_CACHE_HOME: 'cache', XDG_STATE_HOME: 'state' } as const;
/**
 * opencode 1.18 switches. The worktree's own opencode.json and .opencode/ could add MCP servers,
 * plugins (code opencode runs at start) or providers, so project config is off; so are external
 * plugins, the user's ~/.claude skills and prompts, sharing, update checks and LSP downloads.
 */
const OPENCODE_FLAGS = ['OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_PURE', 'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_EXTERNAL_SKILLS',
    'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_SHARE', 'OPENCODE_DISABLE_LSP_DOWNLOAD'];
/**
 * Devin (3000.11) keeps its config, MCP servers, login, sessions and logs in the XDG directories
 * on Linux and macOS (the same layout as opencode's). On Windows it ignores those, and APPDATA on
 * its own, and uses %USERPROFILE%\AppData\{Roaming,Local}\devin; so its child gets a home of its
 * own in the state directory, with APPDATA and LOCALAPPDATA inside it, and HOME there too (checked
 * on 3000.11.234: with the owner logged in, `devin auth status` in that environment says "Not
 * logged in"). Git keeps the user's identity through GIT_CONFIG_GLOBAL (childEnv).
 */
export function devinDirs(stateDir: string, platform = process.platform): Record<string, string> {
    if (platform !== 'win32') return Object.fromEntries(Object.entries(OPENCODE_DIRS).map(([name, dir]) => [name, posix.join(stateDir, dir)]));
    const home = win32.join(stateDir, 'home');
    return { USERPROFILE: home, HOME: home, APPDATA: win32.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: win32.join(home, 'AppData', 'Local') };
}
/** Make Devin's own directories (Windows Devin fails to start without its profile folders). */
export async function ensureDevinDirs(profile: LocalProfile, platform = process.platform): Promise<void> {
    for (const dir of new Set(Object.values(devinDirs(profile.stateDir, platform)))) await mkdir(dir, { recursive: true, mode: 0o700 });
}
const osKeys = new Set(['SYSTEMROOT', 'WINDIR', 'PATH', 'PATHEXT', 'USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'COMSPEC']);
/**
 * Only the variables the OS needs to find programs and home/temp directories, made so a bare
 * program name never resolves to a file in the working directory (a worktree the agent writes):
 * - PATH keeps absolute entries only; `.`, an empty entry or any relative one means "here".
 * - Windows: NoDefaultCurrentDirectoryInExePath=1 stops cmd.exe, SearchPath and libuv (Node's
 *   child_process) from trying the current directory before PATH. PowerShell never does.
 */
export function osEnv(source: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    const absolute = platform === 'win32' ? win32.isAbsolute : posix.isAbsolute;
    for (const [key, value] of Object.entries(source)) {
        if (!osKeys.has(key.toUpperCase()) || value === undefined) continue;
        env[key] = key.toUpperCase() === 'PATH'
            ? value.split(platform === 'win32' ? ';' : ':').filter(e => !!e && absolute(e.replace(/^"(.*)"$/, '$1'))).join(platform === 'win32' ? ';' : ':')
            : value;
    }
    if (platform === 'win32') env.NoDefaultCurrentDirectoryInExePath = '1';
    return env;
}
/** Drop every PATH entry inside one of `roots` (links resolved), in place. */
export async function repoFreePath(env: NodeJS.ProcessEnv, roots: string[], platform = process.platform): Promise<NodeJS.ProcessEnv> {
    const key = Object.keys(env).find(k => k.toUpperCase() === 'PATH');
    if (!key || !env[key]) return env;
    const p = platform === 'win32' ? win32 : posix;
    const norm = (s: string) => (platform === 'win32' ? p.resolve(s).toLowerCase() : p.resolve(s));
    const real = async (s: string) => { try { return await realpath(s); } catch { return s; } };
    const inside = (root: string, target: string) => {
        const rel = p.relative(norm(root), norm(target));
        return rel === '' || (!p.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${p.sep}`));
    };
    const all = [...roots.map(r => p.resolve(r)), ...(await Promise.all(roots.map(real)))];
    const sep = platform === 'win32' ? ';' : ':';
    const kept: string[] = [];
    for (const raw of env[key]!.split(sep)) {
        const entry = raw.replace(/^"(.*)"$/, '$1');
        if (!entry) continue;
        const resolved = await real(entry);
        if (!all.some(r => inside(r, entry) || inside(r, resolved))) kept.push(raw);
    }
    env[key] = kept.join(sep);
    return env;
}
/** Tests replace this; agora-host otherwise asks the file system. */
export const gitConfigExists = { check: (path: string) => existsSync(path) };
/**
 * The user's global git config on Windows: `%USERPROFILE%\.gitconfig`, or git's XDG location
 * `%USERPROFILE%\.config\git\config` when only that exists. Null when the user has neither (or
 * no profile folder is known): git then runs without one.
 */
export function userGitConfig(userProfile: string | undefined, files: { check(path: string): boolean } = gitConfigExists): string | null {
    // A drive or UNC path only: `/c/Users/...` (a Git Bash HOME) is rooted but not a Windows profile folder
    if (!userProfile || !/^(?:[A-Za-z]:[\\/]|\\\\)/.test(userProfile)) return null;
    for (const path of [win32.join(userProfile, '.gitconfig'), win32.join(userProfile, '.config', 'git', 'config')]) if (files.check(path)) return path;
    return null;
}
/** Set a variable, replacing it under any spelling (Windows variable names ignore case). */
function setVar(env: NodeJS.ProcessEnv, name: string, value: string) {
    for (const key of Object.keys(env)) if (key.toUpperCase() === name.toUpperCase()) delete env[key];
    env[name] = value;
}
const getVar = (env: NodeJS.ProcessEnv, name: string) => Object.entries(env).find(([k]) => k.toUpperCase() === name)?.[1];
export function childEnv(profile: LocalProfile, source: NodeJS.ProcessEnv = process.env, platform = process.platform): NodeJS.ProcessEnv {
    const env = osEnv(source, platform);
    // Each CLI keeps its settings and login in the profile's stateDir. For Gemini that also keeps
    // the user's own ~/.gemini (and any Google login cached there) out of hosted runs; for
    // opencode the user's ~/.config/opencode and the logins under ~/.local/share/opencode.
    if (profile.adapter === 'opencode') {
        for (const [name, dir] of Object.entries(OPENCODE_DIRS)) env[name] = join(profile.stateDir, dir);
        for (const name of OPENCODE_FLAGS) env[name] = '1';
    } else if (profile.adapter === 'devin') {
        // Devin's config, MCP servers, login and sessions: the user's own stay out of hosted runs.
        // On Windows its home is in the state directory too; git still finds the user's identity
        // (from the user's own profile folder, read before it is redirected: a HOME set by Git Bash
        // can be /c/Users/...)
        if (platform === 'win32') {
            const gitconfig = userGitConfig(getVar(env, 'USERPROFILE'), gitConfigExists);
            if (gitconfig) setVar(env, 'GIT_CONFIG_GLOBAL', gitconfig);
        }
        for (const [name, dir] of Object.entries(devinDirs(profile.stateDir, platform))) setVar(env, name, dir);
    } else if (profile.adapter === 'omp') Object.assign(env, ompEnv(profile, source));
    else env[STATE_DIR_ENV[profile.adapter]] = profile.stateDir;
    // A profile's stateDir can be the user's own CLI folder (Codex runs often share it), so the
    // user's agora-mcp hooks may be configured there. They must never act in a hosted run: Stop
    // would keep a headless run going (docs/claude-code-hooks.md). Codex hands hooks the
    // environment it was started with. AGORA_HOOKS turns all agora-mcp hooks off (0.8.1);
    // AGORA_STOP_HOOK is what a 0.8.0 Stop hook knows.
    env.AGORA_HOOKS = 'off';
    env.AGORA_STOP_HOOK = 'off';
    // api_key mode: only this profile's key variable, never logged (docs/provider-terms.md).
    // The codex CLI (0.163 `exec`, no login in CODEX_HOME) reads only CODEX_API_KEY and ignores
    // OPENAI_API_KEY (#165), so it always gets the key under that name. codex-acp keeps the
    // configured name: its `openai-api-key` / `codex-api-key` methods each read their own (terms.ts).
    if (profile.auth === 'api_key' && profile.apiKeyEnv) {
        const key = source[profile.apiKeyEnv];
        // opencode and omp read only OPENROUTER_API_KEY, whichever OPENROUTER_API_KEY_<NAME> holds this agent's key
        const name = profile.adapter === 'codex' && profile.protocol !== 'acp' ? 'CODEX_API_KEY'
            : OPENROUTER_ADAPTERS.has(profile.adapter) ? opencodeProvider(profile.apiKeyEnv)?.env ?? profile.apiKeyEnv : profile.apiKeyEnv;
        if (key) env[name] = key;
    }
    // In an agent box the CLI reaches allowed domains only through the edge's proxy (box.ts)
    if (profile.proxyEnv && inBox(source)) {
        Object.assign(env, proxyVars(source));
        // In a box only the allowlisted hosts answer: no telemetry, error reports or update checks
        // to be blocked (each would be an approval card), and the CLI is pinned in the image anyway
        // (each adapter's switches: box-adapters.ts `quiet.env`)
        const box = boxAdapter(profile.adapter);
        Object.assign(env, box?.quiet.env ?? {});
        // Its own local server stays off the proxy (box-adapters.ts `noProxy`)
        if (box?.noProxy.length) {
            const noProxy = [...new Set([...(env.NO_PROXY ?? '').split(','), ...box.noProxy].map(h => h.trim()).filter(Boolean))].join(',');
            env.NO_PROXY = noProxy; env.no_proxy = noProxy;
        }
    }
    return env;
}
/**
 * oh-my-pi's folders and switches (acp/omp.ts): its agent folder (settings, sessions, the
 * agent.db that would hold a login) in the profile's state directory, and on a machine a home
 * folder there too, so omp never reads the user's ~/.env, ~/.omp or a login saved there. Git
 * still finds the user's identity (~/.gitconfig). In a box the box's home stays (its git
 * identity and npm prefix); it holds nothing but what the box made.
 */
function ompEnv(profile: LocalProfile, source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
    const dirs = ompDirs(profile.stateDir);
    const env: NodeJS.ProcessEnv = { PI_CODING_AGENT_DIR: dirs.agent, OTEL_SDK_DISABLED: 'true', PI_NO_TITLE: '1' };
    if (!inBox(source)) {
        const home = source.HOME ?? source.USERPROFILE;
        const gitconfig = home ? join(home, '.gitconfig') : null;
        if (gitconfig && existsSync(gitconfig)) env.GIT_CONFIG_GLOBAL = gitconfig;
        env.HOME = dirs.home; env.USERPROFILE = dirs.home;
    }
    return env;
}
