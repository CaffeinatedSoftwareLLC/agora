import { mkdir, mkdtemp, rm, writeFile, unlink, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Config, LocalProfile } from './config.js';
import type { Claim } from './types.js';
import { isLurkRun, wakePrompt } from './prompt.js';
import { ensureWorkspace, type Workspace } from './workspaces.js';
import { handoffNotes } from './handoff.js';
import { CODEX_WORDS, resolvePermissions, type Permissions } from './presets.js';
import { ACP_API_KEY_METHODS, checkTerms, DEVIN_HOST_UNVERIFIED, DEVIN_SUBSCRIPTION_ONLY, GEMINI_NOT_HOSTED, HostConfigError, OMP_ACP_ONLY, OPENCODE_ACP_ONLY, opencodeProvider, TermsRefusal, type Adapter, type SiwcRunError } from './terms.js';
import { accessToken, type AccessToken } from './siwc/session.js';
import { SiwcError } from './siwc/oauth.js';
import { DEFAULT_DIR } from './siwc/store.js';
import { PROVIDER_ARGS, type AppServerPlan } from './siwc/appserver.js';
import { sessionPorts } from './preview.js';
import { probeAcp, SESSION_ID, type AcpPlan } from './acp/session.js';
import { geminiBoxPolicy, geminiPolicy } from './acp/permissions.js';
import { OMP_HOST_APPROVAL, ompArgs, ompDirs, ompModel, ompSettings } from './acp/omp.js';
import { CODEX_BOX_QUIET, inBox } from './box.js';
import { BOX_ADAPTERS, boxAdapter } from './box-adapters.js';
import type { StreamSink } from './stream.js';
import { childEnv, ensureDevinDirs, repoFreePath } from './child-env.js';
import { DEVIN_PROJECT_CONFIG, DEVIN_SESSION_MODE, devinConfig, devinProjectConfig } from './devin-config.js';

export interface Launch {
    lurk?: boolean;
    workspace?: Workspace;
    /** Private per-run temp directory (0o700) passed as TMP/TEMP/TMPDIR. */
    tempDir?: string;
    executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; stdin: string;
    adapter: Adapter; cleanup(): Promise<void>;
    /** Live output (stream.ts): set by the scheduler; adapters that can stream call it as the run goes. */
    stream?: StreamSink;
    /** Codex's sandbox for this run, so denials can be read from its output. */
    sandbox?: 'read-only' | 'workspace-write';
    /** Preset names the claim used that this host doesn't define. */
    unknownPresets?: string[];
    /** auth "siwc": drive `codex app-server` on a ChatGPT plan instead of `codex exec`. */
    appServer?: AppServerPlan;
    /** protocol "acp": one ACP session turn instead of the CLI's headless mode. */
    acp?: AcpPlan;
}

/** Where this host keeps Sign in with ChatGPT state (config `siwc.dir`). */
export const siwcDir = (config: Config) => config.siwc?.dir ?? DEFAULT_DIR;

/**
 * The `--settings` argument that runs claude-readonly-hook.js before every Bash call of a read-only
 * Claude run. The rules go in a private file (0600) next to the settings file; both are removed with the run.
 */
export async function claudeReadonlyHook(settingsFile: string, rulesFile: string, rules: string[]): Promise<string[]> {
    const ext = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
    const script = join(dirname(fileURLToPath(import.meta.url)), `claude-readonly-hook.${ext}`);
    await writeFile(rulesFile, JSON.stringify(rules), { mode: 0o600 });
    const command = `"${process.execPath}" "${script}" "${rulesFile}"`;
    await writeFile(settingsFile, JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command, timeout: 10 }] }] } }), { mode: 0o600 });
    // A read-only claim may still grant Edit/Write (allowedTools): keep those tools away from the hook's own files.
    // Edit rules cover Write, NotebookEdit and MultiEdit; `//` anchors at the filesystem root and Windows paths
    // are matched in POSIX form (https://code.claude.com/docs/en/permissions, "Read and Edit"). A deny beats an allow.
    return ['--settings', settingsFile, '--disallowedTools', claudeEditDeny(dirname(settingsFile))];
}

/** An Edit deny rule for everything under `dir`, as an absolute Claude path pattern: `//` plus the path in POSIX
 * form (`C:\a` is `//c/a`, `/home/a` is `//home/a`, a UNC `\\host\share` is already `//host/share`). */
export function claudeEditDeny(dir: string): string {
    const posix = dir.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d: string) => `/${d.toLowerCase()}`).replace(/\/+$/, '');
    return `Edit(${posix.startsWith('//') ? posix : `/${posix}`}/**)`;
}

/** A fresh access token for a siwc profile; sign-in problems become terms refusals with their code. */
async function siwcToken(config: Config, profile: string, force = false): Promise<AccessToken> {
    try { return await accessToken({ dir: siwcDir(config), profile, force }); }
    catch (err) {
        if (err instanceof SiwcError && /^siwc_[a-z_]+$/.test(err.code)) throw new TermsRefusal(err.code as SiwcRunError, err.message);
        throw err;
    }
}
export const resultSchema = { type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'], additionalProperties: false };
/** The switches and settings overlay the start-up probe runs omp with, as every run gets them (acp/omp.ts). */
export function ompProbeArgs(profile: LocalProfile, settingsFile: string, boxed = inBox()): string[] {
    return [...profile.acpArgs, ...(boxed ? ['--yolo'] : OMP_HOST_APPROVAL), '--no-extensions', '--no-skills', '--no-rules', '--config', settingsFile];
}

/**
 * The Devin versions this host accepts without allowUntestedVersion: 3000.11.x and 3000.14.x (Devin ships every
 * few days). Actually exercised: 3000.11.234 (with no login: `--version`, ACP initialize, its config, permission
 * rules, XDG paths, 2026-11-06). 3000.14.30821, the box image's pin since 2026-11-24, is accepted after the
 * checks listed in docs/agent-boxes.md §6.1 (version, `devin acp` initialize, flags and config schema read from
 * the binary) but NOT after a run on a real Devin login.
 */
export const DEVIN_TESTED = /^3000\.1[14]\.\d+$/;
export async function verifyProfile(profile: LocalProfile): Promise<string> {
    if (profile.adapter === 'omp') {
        // omp is pinned (it releases every few days): its version is checked as well as ACP's,
        // started outside the worktree as every run is (acp/omp.ts)
        const dirs = ompDirs(profile.stateDir);
        await mkdir(dirs.home, { recursive: true, mode: 0o700 }); await mkdir(dirs.agent, { recursive: true, mode: 0o700 });
        const settingsFile = join(dirs.home, 'omp-probe.yml');
        const boxed = inBox();
        await writeFile(settingsFile, JSON.stringify(ompSettings({ boxed, restricted: [dirs.agent, dirs.home] })), { mode: 0o600 });
        const probe = await probeAcp({ executable: profile.executable, args: ompProbeArgs(profile, settingsFile, boxed), cwd: profile.workdir, spawnCwd: dirs.home, env: childEnv(profile) });
        const version = probe.split(' ')[1] ?? '';
        if (!testedCliVersion('omp', version) && !profile.allowUntestedVersion) throw new Error('unsupported_cli_version');
        return probe;
    }
    if (profile.adapter === 'devin') {
        if (profile.protocol !== 'acp' || profile.auth !== 'subscription') throw new HostConfigError(DEVIN_SUBSCRIPTION_ONLY);
        if (!inBox() && !profile.allowUnverifiedApprovals) throw new HostConfigError(DEVIN_HOST_UNVERIFIED);
        // Its ACP server calls itself 0.0.0-dev, so the CLI's own version is the gate, then ACP v1.
        // Both run in the state directory: nothing in the owner's workdir is Devin's project there
        await mkdir(profile.stateDir, { recursive: true, mode: 0o700 });
        await ensureDevinDirs(profile);
        const env = childEnv(profile);
        const { stdout } = await promisify(execFile)(profile.executable, ['--version'], { env, cwd: profile.stateDir, windowsHide: true, timeout: 10000, maxBuffer: 4096 });
        const version = /\bdevin (\d+\.\d+\.\d+)\b/.exec(stdout)?.[1];
        if (!version || (!testedCliVersion('devin', version) && !profile.allowUntestedVersion)) throw new Error('unsupported_cli_version');
        // The probe starts no session, but gets a run's config, so nothing is imported or updated
        const probeConfig = join(profile.stateDir, 'devin-probe.json');
        await writeFile(probeConfig, devinConfig(inBox()), { mode: 0o600 });
        return `devin ${version}, ${await probeAcp({ executable: profile.executable, args: ['--config', probeConfig, ...profile.acpArgs], cwd: profile.stateDir, env })}`;
    }
    // ACP: the protocol version is the gate, not the CLI's version string
    if (profile.protocol === 'acp') return probeAcp({ executable: profile.executable, args: profile.acpArgs, cwd: profile.workdir, env: childEnv(profile) });
    if (profile.adapter === 'gemini') throw new HostConfigError(GEMINI_NOT_HOSTED);
    if (profile.adapter === 'opencode') throw new HostConfigError(OPENCODE_ACP_ONLY);
    const { stdout } = await promisify(execFile)(profile.executable, ['--version'], {
        env: childEnv(profile), cwd: profile.workdir, windowsHide: true, timeout: 10000, maxBuffer: 4096,
    });
    const version = /(\d+)\.(\d+)\.(\d+)/.exec(stdout);
    if (!version || (!testedCliVersion(profile.adapter, version[0]) && !profile.allowUntestedVersion)) throw new Error('unsupported_cli_version');
    return version[0];
}

/**
 * The CLI versions this host was tested with: Codex 0.163.x, Claude Code 2.1.x, oh-my-pi 18.17.0
 * exactly (it releases every few days, and the provider, discovery and tool lists in acp/omp.ts
 * are that version's; checked from its ACP agentInfo, verifyProfile). The box image's
 * pins (box-adapters.ts) must pass it; agora-host/test/box.test.ts checks that they do.
 */
export function testedCliVersion(adapter: string, version: string): boolean {
    const v = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
    if (!v) return false;
    return adapter === 'codex' ? v[1] === '0' && v[2] === '163' : adapter === 'claude' ? v[1] === '2' && v[2] === '1'
        : adapter === 'omp' ? version === '18.17.0' : adapter === 'devin' ? DEVIN_TESTED.test(version) : false;
}

/**
 * The rules a Codex app-server approval request is judged by (siwc/approvals.ts): what the owner
 * allowed for this agent ("always" rules and this run's one-time grants), the Agora MCP tools,
 * and the capability words the presets turned on. A preset's Claude rules are left out: for Codex
 * a preset is its sandbox, and an approved request runs outside it, so `dev`'s `Bash(node:*)`
 * must not let any escalated `node` command through without the owner saying so.
 */
export function appServerRules(rules: string[], perms: Permissions, approvedTools: string[]): string[] {
    return [...new Set([...rules, ...approvedTools.map(t => `mcp__agora__${t}`),
        ...(perms.codex.sandbox === 'workspace-write' ? ['write'] : []), ...(perms.codex.network ? ['network'] : []),
        ...(perms.codex.webSearch ? ['web_search'] : [])])];
}

/**
 * The opencode model ID for a profile's model: `provider/model`. An OpenRouter ID as OpenRouter
 * writes it (`qwen/qwen3-coder`) gets the `openrouter/` prefix opencode lists it under.
 */
export function opencodeModel(model: string, provider: string): string {
    return model.toLowerCase().startsWith(`${provider}/`) ? model : `${provider}/${model}`;
}

/**
 * opencode's inline config (OPENCODE_CONFIG_CONTENT, which overrides every config file but a
 * managed one). Only the key's provider is enabled, so opencode can't fall back to another
 * provider or to OpenCode Zen; the profile's model is also the small model (titles), so every
 * call is billed to the model the owner picked. Every tool asks, and acp/session.ts answers
 * from the claim's rules, except its own to-do list, which touches nothing outside the session.
 *
 * `boxed` (yeet mode in an agent box, box-adapters.ts): the box is the sandbox, so every tool is
 * allowed without asking, except web and code search (Exa): they would go through the edge like
 * anything else, but a box has no open web and searches through Agora, so they are off as Claude's
 * WebSearch is. The real way around the edge is a provider-side search model (OpenRouter
 * `:online`), refused for box agents in prepare() and by Agora.
 */
export function opencodeConfig(model: string, provider: string, boxed = false): string {
    return JSON.stringify({ model, small_model: model, enabled_providers: [provider], share: 'disabled', autoupdate: false,
        permission: boxed ? { '*': 'allow', websearch: 'deny', codesearch: 'deny' } : { '*': 'ask', todowrite: 'allow', todoread: 'allow' } });
}

/** Keep the host's secrets out of the shell commands Codex runs on a machine. Checked against codex 0.166: its default
 * filter for names containing KEY, SECRET or TOKEN is off, and `filters` entries merge by name (a `exclude` array would replace any other). */
const CODEX_SHELL_NO_SECRETS = ['AGORA_BOT_TOKEN', 'ACCESS_TOKEN', 'CODEX_API_KEY'].flatMap(n => ['-c', `shell_environment_policy.filters.${n}="exclude"`]);

/** `prompt` replaces the wake prompt: a verify fix turn resuming the same conversation (verify.ts). */
/**
 * `active` is every session this host is running (the scheduler's set), so a preview port range
 * held by a running session is never handed to this one; when none is free, preparing fails.
 */
export async function prepare(config: Config, claim: Claim, prompt?: string, active: ReadonlySet<string> = new Set()): Promise<Launch> {
    const local = config.profiles[claim.profile.name];
    if (!local || local.adapter !== claim.profile.adapter || local.workdirAlias !== claim.profile.workdirAlias) throw new Error('unmapped_profile');
    // Subscription profiles run only for the owner, siwc ones for their plan owner; run approval when required (terms.ts)
    checkTerms(local, claim);
    let plan: AccessToken | undefined;
    if (local.auth === 'siwc') {
        plan = await siwcToken(config, claim.profile.name);
        // The Agora user this host saved at sign-in must be the one the server says owns the plan
        checkTerms(local, claim, plan.agoraUserId);
    }
    const token = config.botTokens[claim.profile.botId];
    if (!token) throw new Error('missing_bot_token');
    const acp = local.protocol === 'acp';
    // An ACP agent lists its own reasoning levels; acp/session.ts matches the effort against them
    const efforts = acp ? null : local.adapter === 'codex' ? ['minimal', 'low', 'medium', 'high', 'xhigh'] : ['low', 'medium', 'high', 'xhigh', 'max'];
    const { effort } = claim.profile;
    let { model } = claim.profile;
    if (effort !== null && efforts && !efforts.includes(effort)) throw new Error('unsupported_effort');
    // opencode's own default would be an OpenCode Zen model, so an opencode profile names its model
    const provider = local.adapter === 'opencode' ? opencodeProvider(local.apiKeyEnv)?.provider ?? null : null;
    if (local.adapter === 'opencode') {
        if (!provider) throw new HostConfigError(OPENCODE_ACP_ONLY);
        if (model === null) throw new Error('opencode_model_required');
        model = opencodeModel(model, provider);
    }
    // omp has OpenRouter only (acp/omp.ts), so its model is an OpenRouter model, named
    if (local.adapter === 'omp') {
        if (opencodeProvider(local.apiKeyEnv)?.provider !== 'openrouter') throw new HostConfigError(OMP_ACP_ONLY);
        if (model === null) throw new Error('omp_model_required');
        model = ompModel(model);
    }
    // In a box, no OpenRouter `:online` model: it searches the web on the provider's side, which
    // the edge never sees (Agora refuses one at box creation too)
    if (inBox() && model !== null && /:online$/i.test(model)) throw new Error('box_model_not_allowed');
    // ACP session IDs are the agent's own; the CLIs use UUIDs
    const nativeId = acp ? SESSION_ID : /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (claim.session.nativeSessionId && !nativeId.test(claim.session.nativeSessionId)) throw new Error('invalid_native_session_id');
    await mkdir(local.stateDir, { recursive: true, mode: 0o700 });
    const workspace = await ensureWorkspace(local, claim);
    // Handoff offers: is the sender's pinned commit here, and how to apply it (handoff.ts)
    const dir = await mkdtemp(join(local.stateDir, 'run-'));
    const tmpDir = join(dir, 'tmp');
    // Every config file a run can write, by what it is; all of them are removed with the run
    const files = { mcpJson: 'mcp.json', mcpToml: 'mcp.toml', schema: 'schema.json', policy: 'policy.toml', omp: 'omp.yml', devin: 'devin.json',
        claudeSettings: 'claude-settings.json', claudeRules: 'claude-rules.json' };
    const paths = Object.fromEntries(Object.entries(files).map(([key, name]) => [key, join(dir, name)])) as Record<keyof typeof files, string>;
    const cleanup = async () => {
        // Remove the private temp dir and known config files inside our run-* dir, then rmdir.
        await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        await Promise.all(Object.values(paths).map(p => unlink(p).catch(() => {})));
        await rmdir(dir).catch(() => {});
    };
    // Presets and allowed tools come with every claim (#73): no restart after an edit
    const rules = [...claim.profile.allowedTools, ...claim.run.grantedTools];
    const perms = resolvePermissions(local.sandbox, claim.profile.toolPresets, rules, config.presets);
    // Box mode (box.ts, docs/agent-boxes.md §8.1): the box is the sandbox, so the CLI runs with
    // its own sandbox and permission prompts off (box-adapters.ts `yeet`). Both the box flag and
    // the image's marker file are needed; never on a machine.
    const yeet = inBox();
    const box = yeet ? boxAdapter(local.adapter) : null;
    const allowAll = !!box?.yeet.acpAllowAll && acp;
    try {
        await mkdir(tmpDir, { recursive: true, mode: 0o700 });
        // The patch files go in private folders inside this run's temp folder, removed with it (handoff.ts)
        const handoffs = await handoffNotes(claim, workspace.cwd, undefined, tmpDir);
        // This session's own preview ports: the only ones browser_preview will load
        const ports = config.preview ? await sessionPorts(config.preview, claim.session.id, new Set([...active, claim.session.id])) : undefined;
        // On a machine the bot token is not in the CLI's own environment, where a shell command
        // the model runs could read it: it reaches the Agora MCP server through that server's
        // own env (below), and Codex through its `env_vars` list. In a box the agent can read
        // its box's bot token by design (docs/agent-boxes.md, credentials), so it stays there.
        const env: NodeJS.ProcessEnv = { ...childEnv(local), AGORA_INSTANCE: config.instance, AGORA_DEFAULT_CHANNEL: claim.session.channelId,
            ...(yeet ? { AGORA_BOT_TOKEN: token } : {}),
            // A private temp folder for this run (0700), removed with the run
            TMP: tmpDir, TEMP: tmpDir, TMPDIR: tmpDir,
            ...(ports ? { AGORA_PREVIEW_PORTS: `${ports.first}-${ports.last}` } : {}),
            ...(provider && model ? { OPENCODE_CONFIG_CONTENT: opencodeConfig(model, provider, allowAll) } : {}) };
        // A PATH entry inside the worktree or repository would let a file the agent wrote win a
        // bare-name lookup over the trusted program (acp/permissions.ts executableTrust)
        await repoFreePath(env, [workspace.cwd, workspace.workdir, local.workdir]);
        // The plan's OAuth access token reaches app-server only through its environment
        if (plan) env.ACCESS_TOKEN = plan.accessToken;
        // Hosted runs are not bring-your-own sessions: no presence socket (agora-mcp src/socket.ts)
        const server = { command: config.mcp.executable, args: [config.mcp.entrypoint, '--no-presence'] };
        if (acp) {
            // The agent starts the Agora MCP server from session/new, so no MCP config is written
            const acpRules = [...new Set([...perms.claude, ...local.approvedTools.map(t => `mcp__agora__${t}`), ...rules.filter(r => CODEX_WORDS.has(r))])];
            const mcpEnv = { AGORA_INSTANCE: config.instance, AGORA_BOT_TOKEN: token, AGORA_DEFAULT_CHANNEL: claim.session.channelId };
            const acpPlan: AcpPlan = {
                prompt: prompt ?? wakePrompt(claim, ports, workspace.branch, handoffs), nativeSessionId: claim.session.nativeSessionId, model, effort, rules: acpRules,
                mcpServers: [{ name: 'agora', ...server, env: (['AGORA_INSTANCE', 'AGORA_BOT_TOKEN', 'AGORA_DEFAULT_CHANNEL'] as const).map(name => ({ name, value: mcpEnv[name] })) }],
                authMethod: local.auth === 'api_key' ? ACP_API_KEY_METHODS[local.apiKeyEnv!] ?? null : null,
                ...(allowAll ? { allowAll: true } : {}),
                // In a box, the requests the box still refuses (Devin's web tools, box-adapters.ts)
                ...(allowAll && box?.yeet.acpDeny ? { allowAllExcept: { names: [...box.yeet.acpDeny.names], kinds: [...box.yeet.acpDeny.kinds] } } : {}),
            };
            // In a box, after the ACP arguments: the adapter's yeet and quiet arguments (box-adapters.ts)
            let args = box ? [...local.acpArgs, ...box.yeet.args, ...box.quiet.args] : local.acpArgs;
            // Gemini: the rules as a policy file; in a box, the box policy instead (every tool but its web tools)
            const policy = local.adapter !== 'gemini' ? '' : allowAll ? geminiBoxPolicy() : geminiPolicy(acpRules);
            if (policy) { await writeFile(paths.policy, policy, { mode: 0o600 }); args = [...args, '--policy', paths.policy]; }
            if (local.adapter === 'omp') {
                // Its settings overlay for this run and its switches (acp/omp.ts). On a machine its
                // approval prompts come as elicitations the host answers. It starts in its own home
                // folder (a restricted folder), so the worktree's .env is never read.
                const own = ompDirs(local.stateDir);
                await mkdir(own.home, { recursive: true, mode: 0o700 });
                await writeFile(paths.omp, JSON.stringify(ompSettings({ boxed: !!box, restricted: [own.agent, own.home, dir] })), { mode: 0o600 });
                args = [...local.acpArgs, ...ompArgs({ approval: box ? [...box.yeet.args, ...box.quiet.args] : OMP_HOST_APPROVAL, settingsFile: paths.omp, model: model!,
                    ...(box ? { rulesFile: join(local.stateDir, box.state.rulesFile) } : {}) })];
                acpPlan.spawnCwd = own.home;
                if (!box) acpPlan.elicitation = 'omp';
            }
            if (local.adapter === 'devin') {
                // On a machine: only with the owner's opt-in to unverified approvals, and never in a
                // worktree with Devin project config (its hooks run unasked)
                if (!yeet && !local.allowUnverifiedApprovals) throw new HostConfigError(DEVIN_HOST_UNVERIFIED);
                if (!yeet && await devinProjectConfig(workspace.cwd)) throw new HostConfigError(DEVIN_PROJECT_CONFIG);
                await ensureDevinDirs(local);
                // `--config` is a global option, so it comes before `acp`
                await writeFile(paths.devin, devinConfig(allowAll, local.approvedTools), { mode: 0o600 });
                args = ['--config', paths.devin, ...args];
                acpPlan.sessionMode = DEVIN_SESSION_MODE;
            }
            return { executable: local.executable, args, env, cwd: workspace.cwd, workspace, tempDir: tmpDir, adapter: local.adapter, stdin: '', cleanup,
                lurk: isLurkRun(claim), unknownPresets: perms.unknownPresets, acp: acpPlan };
        }
        if (local.adapter === 'gemini') throw new HostConfigError(GEMINI_NOT_HOSTED);
        await writeFile(paths.schema, JSON.stringify(resultSchema), { mode: 0o600 });
        let args: string[];
        if (local.adapter === 'codex') {
            // Codex hands the MCP server this name from its own environment (`env_vars`), so the token
            // has to be there. Codex's shell tool inherits that environment, so
            // the names in CODEX_SHELL_NO_SECRETS are excluded (codex 0.166 filters nothing by default).
            env.AGORA_BOT_TOKEN = token;
            // A top-level CLI override replaces the MCP map: inherited servers/tokens are not passed through.
            // approval_mode "approve" pre-approves a listed tool; Codex 0.163 accepts auto|prompt|writes|approve.
            const tools = [...new Set([...local.approvedTools, ...perms.codex.mcpTools])].map(t => `${t}={approval_mode="approve"}`).join(',');
            const mcp = `{agora={command=${JSON.stringify(server.command)},args=${JSON.stringify(server.args)},env_vars=["AGORA_INSTANCE","AGORA_BOT_TOKEN","AGORA_DEFAULT_CHANNEL"],required=true,tools={${tools}}}}`;
            await writeFile(paths.mcpToml, `mcp_servers=${mcp}\n`, { mode: 0o600 });
            if (plan) {
                // codex app-server with OpenAI's ChatGPT-plan provider; model, effort, sandbox and
                // output schema go over JSON-RPC (siwc/appserver.ts)
                // "on-request": Codex asks before anything outside its sandbox, and the host
                // answers from the rules or a tool-request card (siwc/approvals.ts, #93)
                args = ['app-server', '--listen', 'stdio://', ...PROVIDER_ARGS, ...(yeet ? CODEX_BOX_QUIET : []),
                    '-c', 'approval_policy="on-request"', '-c', `mcp_servers=${mcp}`, ...(yeet ? [] : CODEX_SHELL_NO_SECRETS),
                    ...(perms.codex.network ? ['-c', 'sandbox_workspace_write.network_access=true'] : []),
                    ...(perms.codex.webSearch ? ['-c', 'web_search="live"'] : []),
                    ...(process.platform === 'win32' ? ['-c', `windows.sandbox=${JSON.stringify(local.windowsSandbox)}`] : [])];
                const profileName = claim.profile.name;
                const appServer: AppServerPlan = {
                    threadId: claim.session.nativeSessionId, prompt: prompt ?? wakePrompt(claim, ports, workspace.branch, handoffs),
                    outputSchema: isLurkRun(claim) ? null : resultSchema, model, effort, sandbox: perms.codex.sandbox,
                    refresh: async () => (await siwcToken(config, profileName, true)).accessToken,
                    rules: appServerRules(rules, perms, local.approvedTools), roots: [workspace.workdir, local.workdir],
                };
                return { executable: local.executable, args, env, cwd: workspace.cwd, workspace, tempDir: tmpDir, adapter: 'codex', stdin: '', cleanup, lurk: isLurkRun(claim),
                    sandbox: perms.codex.sandbox, unknownPresets: perms.unknownPresets, appServer };
            }
            // Box mode (box.ts, docs/agent-boxes.md §8.1): the box is the sandbox, so Codex runs
            // with its own sandbox and approvals off. Presets don't apply inside a box; web search
            // stays off because a box has no open web (§4.2). Never on a machine.
            const codexBox = BOX_ADAPTERS.codex;
            const policy = yeet ? [...codexBox.yeet.args, '-c', `mcp_servers=${mcp}`, ...codexBox.yeet.noOpenWeb, ...codexBox.quiet.args]
                : ['-s', perms.codex.sandbox, '-c', 'approval_policy="never"', '-c', `mcp_servers=${mcp}`, ...CODEX_SHELL_NO_SECRETS,
                    ...(perms.codex.network ? ['-c', 'sandbox_workspace_write.network_access=true'] : []),
                    ...(perms.codex.webSearch ? ['-c', 'web_search="live"'] : []),
                    ...(process.platform === 'win32' ? ['-c', `windows.sandbox=${JSON.stringify(local.windowsSandbox)}`] : [])];
            args = ['exec', '--ignore-user-config', ...policy,
                ...(model !== null ? ['-m', model] : []),
                ...(effort !== null ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : []),
                ...(claim.session.nativeSessionId ? ['resume', claim.session.nativeSessionId] : []),
                '--json', ...(!isLurkRun(claim) ? ['--output-schema', paths.schema] : []), '-'];
        } else {
            // Only Claude reads this file, and it holds the bot token: no other adapter's run dir gets it
            await writeFile(paths.mcpJson, JSON.stringify({
                mcpServers: {
                    agora: {
                        ...server,
                        env: { AGORA_INSTANCE: config.instance, AGORA_BOT_TOKEN: token, AGORA_DEFAULT_CHANNEL: claim.session.channelId },
                    },
                },
            }), { mode: 0o600 });
            const allowed = [...new Set([...local.approvedTools.map(t => `mcp__agora__${t}`), ...perms.claude])];
            // A read-only run: Claude's `Bash(git diff:*)` accepts any arguments, so a hook checks every Bash call
            // with the same rules as the ACP layer (claude-readonly-hook.ts). Never in a box or for other presets.
            const hookArgs = !yeet && perms.codex.sandbox === 'read-only' && perms.claude.some(r => /^Bash\(git (?:status|diff|log|show):\*\)$/.test(r)) ? await claudeReadonlyHook(paths.claudeSettings, paths.claudeRules, perms.claude) : [];
            // Box mode: no permission prompts and every tool but WebSearch, which would reach the
            // open web around the edge (docs/agent-boxes.md §4.2, §8.1). Never on a machine.
            const claudeBox = BOX_ADAPTERS.claude;
            const policy = yeet ? [...claudeBox.yeet.args, ...claudeBox.yeet.noOpenWeb, ...claudeBox.quiet.args]
                : ['--permission-mode', 'manual', '--permission-prompts', 'none'];
            args = ['-p', '--output-format', 'stream-json', '--verbose', ...(claim.profile.liveOutput !== false ? ['--include-partial-messages'] : []), ...policy,
                '--strict-mcp-config', '--mcp-config', paths.mcpJson, ...hookArgs,
                ...(model !== null ? ['--model', model] : []),
                ...(effort !== null ? ['--effort', effort] : []),
                ...(!isLurkRun(claim) ? ['--json-schema', JSON.stringify(resultSchema)] : []),
                ...(!yeet && allowed.length ? ['--allowedTools', allowed.join(',')] : []),
                ...(local.caps.maxBudgetUsd !== undefined ? ['--max-budget-usd', String(local.caps.maxBudgetUsd)] : []),
                ...(claim.session.nativeSessionId ? ['--resume', claim.session.nativeSessionId] : [])];
        }
        return { executable: local.executable, args, env, cwd: workspace.cwd, workspace, tempDir: tmpDir, adapter: local.adapter, stdin: prompt ?? wakePrompt(claim, ports, workspace.branch, handoffs), cleanup, lurk: isLurkRun(claim),
            ...(local.adapter === 'codex' && !yeet ? { sandbox: perms.codex.sandbox } : {}), unknownPresets: perms.unknownPresets };
    } catch (err) { await cleanup(); throw err; }
}
// Environment building (child-env.ts), Devin's config (devin-config.ts) and output parsing (output.ts) live in their own
// files; process.ts, devin.ts, the live adapters and the tests still import them from here.
export { devinDirs, ensureDevinDirs, gitConfigExists, userGitConfig, childEnv, osEnv, repoFreePath } from './child-env.js';
export { DEVIN_PROJECT_CONFIG, DEVIN_SESSION_MODE, DEVIN_WEB_TOOLS, devinConfig, devinProjectConfig } from './devin-config.js';
// Reading a CLI's output moved to output.ts; process.ts and the tests still import it from here.
export { parseOutput } from './output.js';
