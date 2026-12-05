/**
 * The box adapter registry, in-box side (docs/agent-boxes.md §8, "Adding a box adapter"):
 * how agora-host runs each CLI inside an agent box. The server's half (default allowlist,
 * telemetry hosts, login domains, the image pins) is src/lib/boxes/adapters.ts in the Agora
 * repo; test/unit/box-adapters.unit.test.ts there checks that the two agree, and that
 * box/Dockerfile installs and links every adapter.
 *
 * Everything here applies only in box mode (box.ts inBox: the flag and the image's marker
 * file), never on a machine. No imports: the server's test reads this file as it is.
 */

export interface BoxAdapterRuntime {
    /** Where box/Dockerfile links the pinned CLI (the fake one in the test image). */
    executable: string;
    /** The image's pin, the same as the server registry's (and box/Dockerfile's ARG). */
    version: string;
    /** "cli": the CLI's own headless mode; "acp": Agent Client Protocol over stdio (acp/session.ts). */
    protocol: 'cli' | 'acp';
    /** Fixed arguments that start the ACP agent; empty for "cli". */
    acpArgs: readonly string[];
    /** Sign-in modes a box of this adapter accepts, as the server registry has them. */
    authModes: readonly ('subscription' | 'api_key')[];
    /** The variable boxd sets the API key in; agora-host passes it to the CLI only. */
    apiKeyEnv: string;
    /**
     * The CLI's own login, run by the box login relay (box-login.ts, §8.2): its arguments, the
     * hosts its sign-in URL may be on (nothing else is relayed), and how the owner finishes it:
     * "device" (approve a one-time code on the vendor's page) or "paste" (paste back a code).
     * null for an adapter with no login (API key only); the relay refuses it.
     */
    login: { args: readonly string[]; hosts: readonly string[]; kind: 'device' | 'paste' } | null;
    /**
     * Non-essential traffic off (telemetry, error reports, update checks, plugin downloads):
     * each would only be refused at the edge, and the CLI is pinned in the image anyway.
     * `env` goes into the CLI's environment, `args` before its subcommand's other arguments.
     */
    quiet: { env: Readonly<Record<string, string>>; args: readonly string[] };
    /**
     * Live terminal mode (live-terminal.ts, live-adapters.ts), for an adapter that has it. `delivery`
     * and `tokens` are the server registry's `live` (how a chat message reaches the running CLI, and
     * whether the CLI reports token use). The rest is what its interactive CLI needs differently from
     * a headless run: `unset` names `quiet.env` switches that must NOT be set, `env` is added in
     * their place.
     */
    live?: { delivery: 'mcp' | 'host'; tokens: boolean; unset: readonly string[]; env: Readonly<Record<string, string>> };
    /**
     * Hosts the CLI reaches without the edge's proxy, added to NO_PROXY (boxd sets `edge`): the
     * CLI's own local server, which it would otherwise ask the edge for and be refused.
     */
    noProxy: readonly string[];
    /**
     * Yeet mode (§8.1): the box is the sandbox. `args` turn the CLI's own sandbox and permission
     * prompts off; `noOpenWeb` turns off tools that reach the open web around the edge (a
     * provider-side web search). `acpAllowAll`: an ACP agent's permission requests are all
     * allowed (its own config is also set to allow, see adapters.ts opencodeConfig). `acpDeny`:
     * requests the host still refuses under acpAllowAll, by tool name or ACP tool kind (Devin's
     * web tools, which may run on Devin's side, around the edge; Gemini's Google Search and web fetch).
     */
    yeet: { args: readonly string[]; noOpenWeb: readonly string[]; acpAllowAll: boolean; acpDeny?: { names: readonly string[]; kinds: readonly string[] } };
    /**
     * The box rules (/opt/agora/AGENTS.md) as the CLI's global instructions file, and settings
     * files written once if absent; both relative to the profile's state directory.
     */
    state: { rulesFile: string; files: Readonly<Record<string, string>> };
}

export const BOX_ADAPTERS = {
    claude: {
        executable: '/opt/agora/bin/claude',
        version: '2.1.311',
        protocol: 'cli',
        acpArgs: [],
        authModes: ['subscription', 'api_key'],
        apiKeyEnv: 'ANTHROPIC_API_KEY',
        login: { args: ['auth', 'login', '--claudeai'], hosts: ['claude.ai', 'claude.com', 'anthropic.com'], kind: 'paste' },
        // code.claude.com/docs/en/network-config
        quiet: {
            env: {
                // Telemetry, error reports, auto-updates, /feedback, release notes and feature flags
                CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
                DISABLE_AUTOUPDATER: '1',
                // The official plugin marketplace is cloned from github.com, which a box reaches only
                // through the git broker: every start would make a card
                CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
            },
            args: [],
        },
        noProxy: [],
        yeet: { args: ['--dangerously-skip-permissions'], noOpenWeb: ['--disallowedTools', 'WebSearch'], acpAllowAll: false },
        // A live terminal is fed through Claude Code Channels, and Claude Code switches Channels on through a
        // feature flag it fetches from api.anthropic.com. CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC (and
        // DISABLE_TELEMETRY) "also disables feature-flag fetching" (code.claude.com/docs/en/env-vars), and the
        // CLI then starts with "Channels are not currently available": no chat message ever reaches it. So a
        // live terminal runs without that switch and with the narrower ones that leave flags alone. The
        // telemetry hosts stay refused at the box's edge either way (docs/agent-boxes.md §4.3); what this
        // lets through is what Claude Code sends to api.anthropic.com itself.
        // MCP_PROTOCOL_NEGOTIATION: a channel server that negotiates MCP revision 2026-07-28 "can't deliver
        // channel messages" (code.claude.com/docs/en/mcp, Claude Code 2.1.274 and later).
        live: {
            delivery: 'mcp', tokens: false,
            unset: ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'DISABLE_TELEMETRY', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK'],
            env: { DISABLE_ERROR_REPORTING: '1', DISABLE_BUG_COMMAND: '1', DISABLE_FEEDBACK_COMMAND: '1', CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: '1',
                MCP_PROTOCOL_NEGOTIATION: 'legacy' },
        },
        // The CLI is pinned in the image; it must not try to update itself (§6)
        state: { rulesFile: 'CLAUDE.md', files: { 'settings.json': '{\n  "env": { "DISABLE_AUTOUPDATER": "1" }\n}\n' } },
    },
    codex: {
        executable: '/opt/agora/bin/codex',
        version: '0.163.0',
        protocol: 'cli',
        acpArgs: [],
        authModes: ['subscription', 'api_key'],
        apiKeyEnv: 'CODEX_API_KEY',
        login: { args: ['login', '--device-auth'], hosts: ['openai.com', 'chatgpt.com'], kind: 'device' },
        // Usage metrics to ab.chatgpt.com, feedback reports to Sentry, and the update check (§4.2.1).
        // Root-level `-c` overrides, accepted by `codex exec`, `codex app-server` and `codex login`
        // alike (Codex type-checks them, so a renamed key fails loudly)
        quiet: { env: {}, args: ['-c', 'analytics.enabled=false', '-c', 'feedback.enabled=false', '-c', 'check_for_update_on_startup=false'] },
        noProxy: [],
        yeet: { args: ['--dangerously-bypass-approvals-and-sandbox'], noOpenWeb: ['-c', 'web_search="disabled"'], acpAllowAll: false },
        state: { rulesFile: 'AGENTS.md', files: {} },
    },
    opencode: {
        executable: '/opt/agora/bin/opencode',
        version: '1.18.34',
        protocol: 'acp',
        acpArgs: ['acp'],
        // An OpenRouter key only (terms.ts OPENCODE_ACP_ONLY); opencode reads OPENROUTER_API_KEY
        authModes: ['api_key'],
        apiKeyEnv: 'OPENROUTER_API_KEY',
        login: null,
        // On top of the switches every opencode run gets (adapters.ts OPENCODE_FLAGS: no update
        // checks, sharing, LSP downloads, external plugins): no default plugins either, which
        // opencode would otherwise install from npm at start
        quiet: { env: { OPENCODE_DISABLE_DEFAULT_PLUGINS: '1' }, args: [] },
        // `opencode acp` talks to its own server on 127.0.0.1:4096 over HTTP, and Bun sends that
        // through HTTP_PROXY too: without this every session/new fails (checked on 1.18.34)
        noProxy: ['localhost', '127.0.0.1', '::1'],
        // Its permission config allows everything but web search (adapters.ts opencodeConfig)
        yeet: { args: [], noOpenWeb: [], acpAllowAll: true },
        // Live terminal mode: the terminal UI's own local server takes the message and reports state and tokens (live-opencode.ts)
        live: { delivery: 'host', tokens: true, unset: [], env: {} },
        // XDG_CONFIG_HOME is <state>/config (adapters.ts): opencode's global rules file
        state: { rulesFile: 'config/opencode/AGENTS.md', files: {} },
    },
    omp: {
        executable: '/opt/agora/bin/omp',
        version: '18.17.0',
        protocol: 'acp',
        acpArgs: ['acp'],
        // An OpenRouter key only (terms.ts OMP_ACP_ONLY): omp's subscription logins (Claude,
        // ChatGPT, Copilot, Cursor, Devin) are never offered, and every model provider but
        // OpenRouter is disabled in its settings (acp/omp.ts)
        authModes: ['api_key'],
        apiKeyEnv: 'OPENROUTER_API_KEY',
        login: null,
        // On top of what every omp run gets (acp/omp.ts: no update check or install, OTLP export,
        // auto-QA reports, Spotlight or Exa; nothing discovered from the repository)
        quiet: { env: { OTEL_SDK_DISABLED: 'true' }, args: [] },
        noProxy: [],
        // --yolo: no prompts. Web search and the browser are denied tools in every mode
        // (acp/omp.ts ompSettings), so nothing to add for the open web
        yeet: { args: ['--yolo'], noOpenWeb: [], acpAllowAll: true },
        // PI_CODING_AGENT_DIR is <state>/agent (adapters.ts); the host passes this file to omp
        // with --append-system-prompt, as omp's own discovery is off
        state: { rulesFile: 'agent/AGENTS.md', files: {} },
    },
    devin: {
        executable: '/opt/agora/bin/devin',
        version: '3000.14.30821',
        protocol: 'acp',
        acpArgs: ['acp'],
        // The owner's own Devin login, relayed into the box (Cognition's terms: account holder only)
        authModes: ['subscription'],
        // Never set by boxd (no api_key mode): the variable `devin acp` would read an account token from
        apiKeyEnv: 'WINDSURF_API_KEY',
        // `devin auth login` opens a browser on a localhost redirect; this flow prints the sign-in
        // URL on app.devin.ai and reads the code the owner pastes back (checked on 3000.14.30821)
        // (on app.devin.ai; it prints a windsurf.com sign-in link when it can't resolve its deployment)
        login: { args: ['auth', 'login', '--force-manual-token-flow'], hosts: ['devin.ai', 'windsurf.com'], kind: 'paste' },
        // No switches for these: auto-update and every config import are off in the config each run
        // gets (adapters.ts devinConfig) and in the settings file below, which the login reads. Its
        // feature flags, Sentry reports and update checks are refused at the edge (the server half)
        quiet: { env: {}, args: [] },
        noProxy: [],
        // Not bypass: the session stays in Devin's "Code" mode with every tool allowed in its config
        // but the web tools (adapters.ts devinConfig), so what it still asks reaches the host, which
        // allows it unless it is a web tool or a fetch (Devin's search and fetch may run on Devin's
        // side, around the edge; a box fetches through its edge with curl)
        yeet: { args: [], noOpenWeb: [], acpAllowAll: true, acpDeny: { names: ['web_search', 'websearch', 'search_web', 'webfetch', 'web_fetch', 'read_url', 'read_url_content'], kinds: ['fetch'] } },
        // XDG_CONFIG_HOME is <state>/config (adapters.ts): Devin's global rules file and user config
        state: {
            rulesFile: 'config/devin/AGENTS.md',
            files: {
                'config/devin/config.json': '{\n  "auto_update": false,\n  "read_config_from": { "agents_standard": false, "cursor": false, "windsurf": false, "claude": false, '
                    + '"copilot": false, "codex": false, "kiro": false, "opencode": false, "zed": false, "cloud": false },\n'
                    + '  "process_model": "in-process"\n}\n',
            },
        },
    },
    gemini: {
        executable: '/opt/agora/bin/gemini',
        version: '0.72.0',
        protocol: 'acp',
        acpArgs: ['--acp'],
        // A Gemini API key only (terms.ts GEMINI_SUBSCRIPTION_REFUSAL): a Google account login is never
        // hosted, on a machine or in a box, so there is no login to relay
        authModes: ['api_key'],
        apiKeyEnv: 'GEMINI_API_KEY',
        login: null,
        // docs/reference/configuration.md at v0.72.0. OpenTelemetry export off whatever a settings file
        // says; no Docker sandbox of its own (the box is the sandbox, and there is no Docker in it); the
        // workdir is trusted for the session, without which 0.72 runs in "safe mode" and connects to no
        // MCP server, the Agora one included (docs/cli/trusted-folders.md). Usage statistics, the update
        // check and the repository's .env files are switched off in the settings file below: they have
        // no environment switch.
        quiet: { env: { GEMINI_TELEMETRY_ENABLED: 'false', GEMINI_SANDBOX: 'false', GEMINI_CLI_TRUST_WORKSPACE: 'true' }, args: [] },
        noProxy: [],
        // Not --yolo: its policy file (acp/permissions.ts geminiBoxPolicy, passed with --policy) allows
        // every tool but Google Search and web fetch, which run on Google's side, around the edge, and
        // are denied there so the model never sees them. What still asks reaches the host, which allows
        // it unless it is one of those two.
        yeet: { args: [], noOpenWeb: [], acpAllowAll: true, acpDeny: { names: ['google_web_search', 'googlesearch', 'web_fetch', 'webfetch'], kinds: ['fetch'] } },
        // GEMINI_CLI_HOME is the state directory (adapters.ts); the CLI keeps its files in .gemini inside it
        state: {
            rulesFile: '.gemini/GEMINI.md',
            files: {
                '.gemini/settings.json': '{\n  "general": { "enableAutoUpdate": false, "enableAutoUpdateNotification": false },\n'
                    + '  "privacy": { "usageStatisticsEnabled": false },\n  "telemetry": { "enabled": false },\n'
                    + '  "advanced": { "ignoreLocalEnv": true },\n  "security": { "auth": { "selectedType": "gemini-api-key", "enforcedType": "gemini-api-key" } }\n}\n',
            },
        },
    },
} as const satisfies Record<string, BoxAdapterRuntime>;

export type BoxAdapterName = keyof typeof BOX_ADAPTERS;
export const BOX_ADAPTER_NAMES = Object.keys(BOX_ADAPTERS) as [BoxAdapterName, ...BoxAdapterName[]];

/** The adapter's in-box entry, or null when boxes don't run it. */
export function boxAdapter(adapter: string): BoxAdapterRuntime | null {
    return Object.prototype.hasOwnProperty.call(BOX_ADAPTERS, adapter) ? BOX_ADAPTERS[adapter as BoxAdapterName] : null;
}
