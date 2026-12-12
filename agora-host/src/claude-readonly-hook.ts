/**
 * Claude Code PreToolUse hook for read-only runs (adapters.ts `claudeReadonlyHook`).
 *
 * Claude Code's own matcher reads `Bash(git diff:*)` as "any arguments after the prefix", so
 * `git diff --output=/some/file` would pass it. This hook asks the same question the ACP layer
 * asks (`allowedCall`, which applies `gitReadonlyArgsSafe`) and denies everything else. It fails
 * closed: any problem reading its input or its rules file is a denial.
 *
 * Contract (https://code.claude.com/docs/en/hooks, PreToolUse): the tool call arrives as JSON on
 * stdin (`tool_name`, `tool_input.command`); exit code 2 blocks the call and stderr is the reason;
 * exit 0 with no output makes no decision, so the normal permission rules still apply.
 *
 * Usage: node claude-readonly-hook.js <rules.json>   (rules.json: the run's claude rules, a JSON array of strings)
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { allowedCall } from './acp/permissions.js';

export type HookVerdict = { allow: true } | { allow: false; reason: string };

/** Decide one hook input (the raw stdin text) against the run's rules. */
export function decide(stdin: string, rules: unknown): HookVerdict {
    if (!Array.isArray(rules) || !rules.every(r => typeof r === 'string')) return { allow: false, reason: 'read-only hook: rules unreadable' };
    let input: any;
    try { input = JSON.parse(stdin); } catch { return { allow: false, reason: 'read-only hook: input is not JSON' }; }
    if (!input || typeof input !== 'object' || typeof input.tool_name !== 'string') return { allow: false, reason: 'read-only hook: unexpected input' };
    // The settings matcher only sends Bash here; any other tool is left to the permission rules
    if (input.tool_name !== 'Bash') return { allow: true };
    const command = input.tool_input?.command;
    if (typeof command !== 'string' || !command.trim()) return { allow: false, reason: 'read-only hook: no command' };
    return allowedCall({ kind: 'execute', rawInput: { command } }, new Set(rules as string[]))
        ? { allow: true }
        : { allow: false, reason: 'Blocked in a read-only run: only git status, diff, log and show with plain read-only options are allowed' };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
    let verdict: HookVerdict;
    try {
        verdict = decide(readFileSync(0, 'utf8'), JSON.parse(readFileSync(process.argv[2] ?? '', 'utf8')));
    } catch { verdict = { allow: false, reason: 'read-only hook: failed' }; }
    if (!verdict.allow) { process.stderr.write(`${verdict.reason}\n`); process.exit(2); }
    process.exit(0);
}
