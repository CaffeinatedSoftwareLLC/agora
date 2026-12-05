import { afterEach, describe, expect, it } from 'vitest';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { allowedCall, executableTrust, locationsInside } from '../src/acp/permissions.js';
import { answerServerRequest, insideWorktree, type ApprovalContext } from '../src/siwc/approvals.js';
import { readRunImage } from '../src/images.js';
import { ensureWorkspace, git, validateWorkspace } from '../src/workspaces.js';
import { claim, config, tempDir } from './helpers.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe('worktree sandbox escape prevention', () => {
    it('blocks .git and Windows git~N metadata paths in ACP and SIWC approvals', async () => {
        const t = await tempDir(); cleanups.push(t.cleanup);
        expect(await locationsInside({ kind: 'edit', rawInput: { file_path: '.git' } }, t.dir)).toBe('outside');
        expect(await locationsInside({ kind: 'edit', rawInput: { file_path: '.git/config' } }, t.dir)).toBe('outside');
        expect(await locationsInside({ kind: 'edit', rawInput: { file_path: 'sub/.git./hooks/pre-commit' } }, t.dir)).toBe('outside');
        expect(await locationsInside({ kind: 'edit', rawInput: { file_path: 'GIT~1/config' } }, t.dir)).toBe('outside');
        expect(await insideWorktree(t.dir, ['.git'])).toBe(false);
        expect(await insideWorktree(t.dir, ['sub/.git/config'])).toBe(false);
        expect(await insideWorktree(t.dir, ['git~1'])).toBe(false);
        expect(await insideWorktree(t.dir, ['src/index.ts'])).toBe(true);
    });

    it('blocks readonly git diff/log/show arbitrary read/write flags and Windows %VAR% syntax', () => {
        const ro = new Set(['Bash(git status:*)', 'Bash(git diff:*)', 'Bash(git log:*)', 'Bash(git show:*)']);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git diff HEAD' } }, ro)).toBe(true);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git diff --no-index /dev/null /etc/passwd' } }, ro)).toBe(false);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git diff --output=/tmp/pwn' } }, ro)).toBe(false);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git log --output /tmp/pwn' } }, ro)).toBe(false);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git show --ext-diff HEAD' } }, ro)).toBe(false);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git diff -c core.fsmonitor=evil' } }, ro)).toBe(false);

        const narrow = new Set(['Bash(git:*)']);
        expect(allowedCall({ kind: 'execute', rawInput: { command: 'git status %AGORA_BOT_TOKEN%' } }, narrow)).toBe(false);
    });

    it('closes ACP search dir_path, move destination, and execute cwd bypasses', async () => {
        const t = await tempDir(); cleanups.push(t.cleanup);
        const work = path.join(t.dir, 'work');
        const outside = path.join(t.dir, 'outside');
        await mkdir(work); await mkdir(outside);

        expect(await locationsInside({ kind: 'search', rawInput: { dir_path: outside, pattern: 'secret' } }, work)).toBe('outside');
        expect(await locationsInside({ kind: 'search', rawInput: { pattern: '../outside' } }, work)).toBe('outside');
        expect(await locationsInside({ kind: 'move', rawInput: { path: 'a.txt', destination: '../outside/a.txt' } }, work)).toBe('outside');

        expect(await executableTrust(
            { kind: 'execute', rawInput: { command: 'git status', cwd: outside } },
            { cwd: work, rules: new Set(['Bash(git:*)']) },
        )).toBe('outside');
        expect(await executableTrust(
            { kind: 'execute', rawInput: { command: 'git status', cwd: outside } },
            { cwd: work, rules: new Set(['Bash']) },
        )).toBe('outside');
    });

    it('canonicalizes granted paths in SIWC permissionsApproval', async () => {
        const t = await tempDir(); cleanups.push(t.cleanup);
        const sub = path.join(t.dir, 'a', 'b');
        await mkdir(sub, { recursive: true });
        const ctx: ApprovalContext = {
            threadId: 'thr', turnId: 'trn', cwd: t.dir, roots: [],
            rules: new Set(['Edit']), items: new Map(), nonce: 'n',
            ask: async () => 'decline', denied: [],
        };
        const ans = await answerServerRequest(1, 'item/permissions/requestApproval', {
            threadId: 'thr', turnId: 'trn', itemId: 'i1', cwd: sub,
            permissions: { fileSystem: { write: ['../..'] } },
        }, ctx, new AbortController().signal);
        const granted = (ans.response as any).result.permissions.fileSystem.write;
        expect(granted).toHaveLength(1);
        expect(path.isAbsolute(granted[0])).toBe(true);
        expect(granted[0]).not.toContain('..');
    });

    it('rejects poisoned .git redirecting outside <commonDir>/worktrees in validateWorkspace', async () => {
        const t = await tempDir(); cleanups.push(t.cleanup);
        const repo = path.join(t.dir, 'repo');
        await mkdir(repo);
        await git(repo, ['init']);
        await git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'init']);
        const c = config(t.dir);
        c.profiles.builder.workdir = repo;
        const w = await ensureWorkspace(c.profiles.builder, claim());
        await validateWorkspace(w);

        const evil = path.join(w.cwd, '.evilgit');
        await mkdir(evil);
        await writeFile(path.join(evil, 'HEAD'), `ref: refs/heads/${w.branch}\n`);
        await writeFile(path.join(evil, 'commondir'), `${w.commonDir}\n`);
        await writeFile(path.join(evil, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfsmonitor = false\n');
        await unlink(path.join(w.cwd, '.git'));
        await writeFile(path.join(w.cwd, '.git'), 'gitdir: .evilgit\n');

        await expect(validateWorkspace(w)).rejects.toThrow('unsafe_workspace_git_dir');
    });

    it('does not trust shared system os.tmpdir() in readRunImage when no private temp dir is passed', async () => {
        const t = await tempDir(); cleanups.push(t.cleanup);
        const sysFile = path.join(tmpdir(), `agora-test-leak-${Date.now()}.png`);
        await writeFile(sysFile, 'secret-img');
        cleanups.push(async () => { await import('node:fs/promises').then(fs => fs.unlink(sysFile).catch(() => {})); });
        await expect(readRunImage(sysFile, t.dir, 1024)).rejects.toThrow('image_outside_run');
    });
});
