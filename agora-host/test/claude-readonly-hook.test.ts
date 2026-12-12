import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide } from '../src/claude-readonly-hook.js';

const RO = ['Read', 'Glob', 'Grep', 'Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)'];
const call = (command: unknown, tool = 'Bash') => JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: tool, tool_input: { command } });
const ok = (command: string) => decide(call(command), RO).allow;

describe('claude read-only hook', () => {
    it('allows the plain read-only git commands', () => {
        for (const c of ['git status', 'git diff', 'git log --oneline -n 5', 'git show HEAD', 'git diff --stat -- src']) expect(ok(c), c).toBe(true);
    });
    it('denies the #458 bypasses and anything outside the rules', () => {
        for (const c of ['git diff --output=/tmp/x', 'git log --output=/tmp/x', 'git diff --ext-diff', 'git show --textconv HEAD', 'git diff --no-index a b',
            'git -c core.pager=evil log', 'git log -c', 'git diff --out"put"=/tmp/x', 'git diff --ou=/tmp/x', 'git diff *', 'git diff; touch x', 'git diff && id',
            'git log $(id)', 'git status > f', 'rm -rf .', 'npm test', 'git push', 'git commit -m x', './git status', '']) expect(ok(c), c).toBe(false);
    });
    it('fails closed on bad input or rules', () => {
        expect(decide('not json', RO).allow).toBe(false);
        expect(decide('{}', RO).allow).toBe(false);
        expect(decide(call(42), RO).allow).toBe(false);
        expect(decide(call('git status'), null).allow).toBe(false);
        expect(decide(call('git status'), [1]).allow).toBe(false);
    });
    it('leaves other tools to the permission rules', () => {
        expect(decide(call('x', 'Read'), RO).allow).toBe(true);
    });
    const built = fileURLToPath(new URL('../dist/claude-readonly-hook.js', import.meta.url));
    it.skipIf(!existsSync(built))('exits 2 from the built script on a denial and on a missing rules file, 0 on an allowed call', () => {
        const dir = mkdtempSync(join(tmpdir(), 'hook-'));
        try {
            const rules = join(dir, 'r.json'); writeFileSync(rules, JSON.stringify(RO));
            const run = (input: string, file: string) => spawnSync(process.execPath, [built, file], { input, encoding: 'utf8' });
            const allowed = run(call('git status'), rules);
            expect(allowed.status).toBe(0);
            const denied = run(call('git diff --output=x'), rules);
            expect(denied.status).toBe(2); expect(denied.stderr).toContain('Blocked');
            expect(run(call('git status'), join(dir, 'missing.json')).status).toBe(2);
        } finally { rmSync(dir, { recursive: true, force: true }); }
    });
});

describe('claudeEditDeny', () => {
    it('anchors POSIX, drive-letter and UNC folders the way Claude path patterns expect', async () => {
        const { claudeEditDeny } = await import('../src/adapters.js');
        expect(claudeEditDeny('/home/a/run-1')).toBe('Edit(//home/a/run-1/**)');
        expect(claudeEditDeny('C:\\Users\\a\\run-1')).toBe('Edit(//c/Users/a/run-1/**)');
        expect(claudeEditDeny('\\\\server\\share\\run-1')).toBe('Edit(//server/share/run-1/**)');
        expect(claudeEditDeny('/home/a/run-1/')).toBe('Edit(//home/a/run-1/**)');
    });
});
