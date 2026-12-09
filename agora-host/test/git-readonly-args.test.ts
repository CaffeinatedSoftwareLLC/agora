import { describe, expect, it } from 'vitest';
import { allowedCall } from '../src/acp/permissions.js';

const RO = new Set(['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)']);
const ok = (command: string) => allowedCall({ kind: 'execute', rawInput: { command } }, RO);
const SUBS = ['status', 'diff', 'log', 'show'];
const UNSAFE = ['output', 'no-index', 'ext-diff', 'textconv', 'exec-path', 'upload-pack', 'git-dir', 'work-tree', 'config-env'];

describe('read-only git claim', () => {
    it('rejects every prefix of each unsafe long option, with and without a value', () => {
        for (const sub of SUBS) for (const opt of UNSAFE) {
            for (let n = 1; n <= opt.length; n++) {
                const flag = `--${opt.slice(0, n)}`;
                for (const arg of [flag, `${flag}=/tmp/x`]) expect(ok(`git ${sub} ${arg}`), `git ${sub} ${arg}`).toBe(false);
                expect(ok(`git ${sub} ${flag} /tmp/x`), `git ${sub} ${flag} /tmp/x`).toBe(false);
            }
        }
    });

    it('rejects options the shell would reassemble from quotes or backslashes', () => {
        for (const sub of SUBS) {
            for (const cmd of ['--out"put"=/tmp/x', "--out'put'=/tmp/x", '--no-"index"', '-"c" core.pager=x', '--out\put=/tmp/x', '\--output=/tmp/x', '"--output"=/tmp/x', "--ext-'diff'"]) {
                expect(ok(`git ${sub} ${cmd}`), `git ${sub} ${cmd}`).toBe(false);
            }
        }
    });

    it('rejects other options that write, read outside the repository or run programs', () => {
        for (const sub of SUBS) for (const a of ['-c', '-O/etc/passwd', '--open-files-in-pager', '--paginate', '--pathspec-from-file=/etc/passwd', '--contents=/etc/passwd']) {
            expect(ok(`git ${sub} ${a}`), `git ${sub} ${a}`).toBe(false);
        }
    });

    it('keeps the ordinary invocations agents run', () => {
        for (const cmd of [
            'git status', 'git status --short', 'git status -s -b', 'git status --porcelain=v1', 'git status -uno', 'git status --short src/index.ts',
            'git diff', 'git diff HEAD', 'git diff --stat', 'git diff --cached', 'git diff --staged --name-only', 'git diff --name-status main...HEAD', 'git diff -U5 -- src',
            'git diff -w --stat src/a.ts', 'git diff --diff-filter=AM --name-only', 'git diff HEAD~1 -- --weird-file-name',
            'git log', 'git log --oneline -n 20', 'git log --oneline -20', 'git log -n20 --graph --decorate', 'git log --pretty=oneline --author=eryk --since=2.weeks',
            'git log -p -- src/a.ts', 'git log --first-parent --no-merges --stat', 'git log -S needle'.replace(' needle', 'needle'),
            'git show HEAD', 'git show HEAD:src/a.ts', 'git show --stat --oneline abc1234', 'git show --name-only --pretty=oneline HEAD~2',
        ]) expect(ok(cmd), cmd).toBe(true);
    });
});

describe('read-only git claim: shell word splitting and globs', () => {
    const odd = [0x0b, 0x0c, 0xa0, 0x2003, 0x3000, 0x85, 0x1680].map(c => String.fromCharCode(c));
    it('refuses whitespace the shell does not split on', () => {
        for (const sub of ['log', 'diff']) for (const ch of odd) {
            expect(ok(`git ${sub} --author=x${ch}-- --output=/tmp/pwn`), `${sub} U+${ch.charCodeAt(0).toString(16)}`).toBe(false);
            expect(ok(`git ${sub} -Sx${ch}-- --output=/tmp/pwn`)).toBe(false);
        }
    });
    it('refuses globs and tilde before -- but not after', () => {
        for (const sub of SUBS) for (const w of ['[-]-output=/tmp/pwn', '?-output=/tmp/pwn', '*output*', '~-', '~root', '~+']) {
            expect(ok(`git ${sub} ${w}`), `${sub} ${w}`).toBe(false);
            expect(ok(`git ${sub} -- ${w}`), `${sub} -- ${w}`).toBe(true);
        }
    });
    it('allows bare --word-diff and -S/-G with a separate value', () => {
        for (const cmd of ['git diff --word-diff', 'git log -S needle', 'git log -G regex -- src', 'git log -S needle --oneline']) expect(ok(cmd), cmd).toBe(true);
        for (const cmd of ['git log -S', 'git log -S --output=/x', 'git log -G [a]b', 'git log -S "a b"', 'git log -n']) expect(ok(cmd), cmd).toBe(false);
    });
});
