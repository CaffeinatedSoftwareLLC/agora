import { lstat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { git } from './workspaces.js';

/** Every source Devin would import settings, rules, skills, hooks or MCP servers from (its docs: read_config_from). */
// `codex` and `kiro` are import sources 3000.13+ has (read from the 3000.14.30821 docs; 3000.11 ignores unknown keys).
const DEVIN_IMPORTS = ['agents_standard', 'cursor', 'windsurf', 'claude', 'copilot', 'codex', 'kiro', 'opencode', 'zed', 'cloud'] as const;
/**
 * Permission rules, as Devin's own reference (bundled with 3000.11.234, docs/reference/
 * permissions.mdx) spells them: whole tools by name (`read`, `edit`, `grep`, `glob`, `exec`, the
 * only tool names it accepts) and paths with `Write(glob)`, which covers both the `edit` and the
 * `write` tool; an absolute `/**` reaches files outside the working directory, a bare `**` the
 * ones in it. Devin's loader takes any string without a word (a typo is silently no rule, checked
 * on 3000.11.234), so these come from the reference, and its own example mixes the two forms in
 * one `ask` list. There is no catch-all rule; anything no rule decides prompts in Code mode
 * except edits in the workspace, which the `edit` and `Write` asks cover.
 */
const DEVIN_TOOLS = ['read', 'edit', 'grep', 'glob', 'exec'] as const;
const DEVIN_WRITES = ['Write(**)', 'Write(/**)'] as const;
/** Devin's web tools (from the 3000.11.234 binary): a search and a fetch that may run on Devin's side, around the edge. */
export const DEVIN_WEB_TOOLS = ['web_search', 'webfetch'] as const;
/**
 * The Devin user config for one run (`devin --config <file> acp`, which replaces the user's own
 * ~/.config/devin/config.json with its permission rules and hooks). No auto-update, no OTel
 * export, and no imports: by default Devin loads Claude Code's, Cursor's, Windsurf's, opencode's,
 * Zed's and Copilot's MCP servers, rules, skills and hooks, and its Devin Cloud ones (it started
 * the Claude Code MCP servers of the user it ran as when tried).
 *
 * On a machine every tool asks (`ask` rules come before the session mode, Devin's "Code" mode,
 * which would otherwise let workspace edits through), so acp/session.ts answers each request from
 * the claim's rules and a denial becomes an approval card. That an edit really reaches the host
 * this way is not yet seen with a logged-in Devin, so host mode needs `allowUnverifiedApprovals`
 * (DEVIN_HOST_UNVERIFIED). The Agora tools the owner always allows are allowed here, since Devin
 * names an MCP call its own way. `.devin/` can't be written: a hooks file there would run
 * commands at the next session start (devinProjectConfig).
 *
 * `boxed` (yeet mode in an agent box): every tool allowed in Devin's own rules, the web tools
 * denied there, and the session stays in Code mode rather than bypass, so whatever Devin still
 * asks reaches the host, which allows it unless it is a web tool (acp/session.ts allowAllExcept).
 */
export function devinConfig(boxed: boolean, agoraTools: readonly string[] = []): string {
    const base = { auto_update: false, read_config_from: Object.fromEntries(DEVIN_IMPORTS.map(k => [k, false])), otel: { enabled: false }, permission_mode: 'normal',
        // 3000.13+ runs ACP sessions in a shared background daemon by default; this host owns the session's process
        // and its lifetime, so it asks for the in-process model that earlier versions had (setting from the docs, not yet seen with a login)
        process_model: 'in-process' };
    return `${JSON.stringify(boxed
        ? { ...base, permissions: { allow: [...DEVIN_TOOLS, ...DEVIN_WRITES, 'mcp__agora__*'], deny: [...DEVIN_WEB_TOOLS] } }
        : { ...base, permissions: {
            allow: [...new Set(agoraTools)].map(t => `mcp__agora__${t}`),
            ask: [...DEVIN_TOOLS, ...DEVIN_WRITES],
            deny: ['Write(.devin/**)', 'Write(**/.devin/**)', 'Write(/**/.devin/**)'],
        } }, null, 2)}\n`;
}
/** The ACP session mode every Devin turn runs in, set again on a resumed session: "Code". */
export const DEVIN_SESSION_MODE = 'accept-edits';
export const DEVIN_PROJECT_CONFIG =
    'This Devin agent did not start: there is a .devin folder in its worktree or a folder above it. Devin runs the hooks and MCP servers in .devin/ without asking, '
    + 'so agora-host runs Devin on a machine only where there is none. Remove it, or run the agent in a box.';
async function present(path: string) { try { await lstat(path); return true; } catch (e: any) { if (e.code === 'ENOENT') return false; throw e; } }
/**
 * Whether Devin could find project config for this worktree: a `.devin` folder in it or in any
 * folder above it up to the filesystem root (the user's home included), or one anywhere in its
 * tracked or untracked files. Devin runs project hooks at session start without a permission
 * request, whatever the user config says (checked on 3000.11.234: a `.devin/hooks.v1.json` in the
 * worktree ran with every import off; one above the repository root or in $HOME did not, but
 * that is Devin's discovery rule today, not a promise), so on a machine such a worktree is
 * refused. Other tools' project files (`.claude/settings.json` hooks, `.mcp.json`,
 * `.cursor/mcp.json`, `.windsurf/`, `opencode.json`, `.zed/`) did not load with every
 * `read_config_from` source off, so they need no refusal. In a box the box is the sandbox.
 */
export async function devinProjectConfig(cwd: string): Promise<boolean> {
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
        if (await present(join(dir, '.devin'))) return true;
        if (dirname(dir) === dir) break;
    }
    return (await git(cwd, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ':(glob)**/.devin/**'])).length > 0;
}
