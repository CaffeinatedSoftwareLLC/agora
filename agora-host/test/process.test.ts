import { PassThrough } from 'node:stream';
import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Launch } from '../src/adapters.js';

const mocked = vi.hoisted(() => ({ spawn: vi.fn(), execFile: vi.fn() }));
vi.mock('node:child_process', () => mocked);
import { ProcessRunner } from '../src/process.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { StreamEvent } from '../src/stream.js';

function fakeChild() {
    const c = Object.assign(new EventEmitter(), { pid: 12345, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
        kill: vi.fn(() => { c.emit('close', 1); return true; }) });
    return c;
}
const launch: Launch = { executable: 'trusted.exe', args: ['--json'], cwd: 'workspace', env: { AGORA_BOT_TOKEN: 'bot_selected' },
    adapter: 'codex', stdin: 'headless prompt', cleanup: async () => {} };
beforeEach(() => { vi.clearAllMocks(); });
describe('process runner (all subprocesses mocked)', () => {
    it('spawns without a shell/visible window, pipes prompt and parses stdout on close', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const running = new ProcessRunner().start(launch);
        expect(mocked.spawn).toHaveBeenCalledWith('trusted.exe', ['--json'], expect.objectContaining({ shell: false, windowsHide: true, env: launch.env }));
        expect(c.stdin.read().toString()).toBe('headless prompt');
        c.stdout.write('{"type":"thread.started","thread_id":"native"}\n');
        c.stdout.write('{"type":"item.completed","item":{"type":"agent_message","text":"{\\"summary\\":\\"Done\\"}"}}\n');
        c.stdout.write('{"type":"turn.completed","usage":{"input_tokens":10,"output_tokens":2}}\n');
        expect(running.tokensUsed?.()).toBe(12);
        c.emit('close', 0);
        expect(await running.result).toMatchObject({ success: true, nativeSessionId: 'native', tokensUsed: 12 });
    });
    it('Windows kill uses only the child PID and /T /F, and waits for close', async () => {
        if (process.platform !== 'win32') return;
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        mocked.execFile.mockImplementation((_exe, _args, _opts, cb) => { c.emit('close', 1); cb(null, { stdout: '', stderr: '' }); });
        const running = new ProcessRunner().start(launch); await running.kill(); await running.result;
        expect(mocked.execFile.mock.calls[0][1]).toEqual(['/PID', '12345', '/T', '/F']);
        expect(mocked.execFile.mock.calls[0][2]).toMatchObject({ windowsHide: true, timeout: 5000 });
    });
    it('failed tree termination raises an error even if a root-only fallback succeeds', async () => {
        if (process.platform !== 'win32') return;
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        mocked.execFile.mockImplementation((_exe, _args, _opts, cb) => cb(new Error('denied')));
        const running = new ProcessRunner().start(launch);
        const rejectedResult = expect(running.result).rejects.toThrow('process_tree_kill_failed');
        await expect(running.kill()).rejects.toThrow('process_tree_kill_failed');
        expect(c.kill).toHaveBeenCalledWith('SIGKILL'); await rejectedResult;
    });
    it('spawn errors are reported without leaking exception/CLI text', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const running = new ProcessRunner().start(launch); c.emit('error', new Error('token: secret'));
        const result = await running.result; expect(result.error).toBe('spawn_failed'); expect(JSON.stringify(result)).not.toContain('secret');
    });
});


it('compares worktree fingerprints including already dirty, removed and newly untracked paths', async () => {
    const { changedSince } = await import('../src/process.js');
    expect(changedSince(new Map([['dirty', 'old'], ['gone', 'contents'], ['same', 'hash']]),
        new Map([['dirty', 'new'], ['untracked', 'contents'], ['same', 'hash']]))).toEqual(['dirty', 'gone', 'untracked']);
    expect(changedSince(null, new Map([['x', 'x']]))).toEqual([]);
});


it('snapshots renamed and untracked paths with spaces using nul-delimited git status', async () => {
    const { worktreeSnapshot } = await import('../src/process.js');
    mocked.execFile.mockImplementation((_exe, args, opts, cb) => {
        expect(args).toEqual([
            '--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null',
            'status', '--porcelain=v1', '-z', '--untracked-files=all',
        ]);
        expect(opts.windowsHide).toBe(true);
        cb(null, { stdout: 'R  new name.txt\0old name.txt\0?? untracked file\0', stderr: '' });
    });
    const snapshot = await worktreeSnapshot('nonexistent-test-dir');
    expect([...snapshot!.keys()]).toEqual(['new name.txt', 'old name.txt', 'untracked file']);
});

describe('live output through the process runner', () => {
    const lines = readFileSync(join(__dirname, 'fixtures', 'claude-partial-read.jsonl'), 'utf8');
    it('streams a Claude run from chunks that split lines, and keeps partial-message events out of the parsed output', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const events: StreamEvent[] = [];
        const running = new ProcessRunner().start({ ...launch, adapter: 'claude', cwd: '/work', lurk: true, stream: e => events.push(e) });
        for (let i = 0; i < lines.length; i += 700) c.stdout.write(lines.slice(i, i + 700));
        c.emit('close', 0);
        const result = await running.result;
        expect(result).toMatchObject({ success: true, nativeSessionId: '8e99695a-d3d2-47e2-bb3d-22be61b41075' });
        expect(events.filter(e => e.type === 'step').map(e => (e as { state: string }).state)).toEqual(['start', 'ok']);
        expect(events.filter(e => e.type === 'text').map(e => (e as { delta: string }).delta).join('')).toBe('`notes.txt` has one line: "hello world".');
    });
    it('streams a Codex run (real codex exec --json output) and still parses the result', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const events: StreamEvent[] = [];
        const running = new ProcessRunner().start({ ...launch, cwd: 'C:\work', lurk: true, stream: e => events.push(e) });
        c.stdout.write(readFileSync(join(__dirname, 'fixtures', 'codex-exec-command.jsonl'), 'utf8')); c.emit('close', 0);
        expect(await running.result).toMatchObject({ success: true, nativeSessionId: '01a1d634-b320-73b0-a5ef-9d7a81053a48' });
        expect(events.map(e => e.type + ':' + ((e as { state?: string }).state ?? ''))).toEqual(['text:', 'step:start', 'step:ok', 'text:']);
    });
    it('a throwing stream sink never fails the run', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const running = new ProcessRunner().start({ ...launch, cwd: 'C:\work', lurk: true, stream: () => { throw new Error('boom'); } });
        c.stdout.write(readFileSync(join(__dirname, 'fixtures', 'codex-exec-command.jsonl'), 'utf8')); c.emit('close', 0);
        expect(await running.result).toMatchObject({ success: true });
    });
    it('a run without a stream sink behaves as before', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const running = new ProcessRunner().start({ ...launch, adapter: 'claude', cwd: '/work', lurk: true });
        c.stdout.write(lines); c.emit('close', 0);
        expect(await running.result).toMatchObject({ success: true });
    });
    it('a flood of partial-message events cannot hit the output limit', async () => {
        const c = fakeChild(); mocked.spawn.mockReturnValue(c);
        const running = new ProcessRunner().start({ ...launch, adapter: 'claude', cwd: '/work', lurk: true });
        const delta = JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x'.repeat(1000) } } }) + '\n';
        for (let i = 0; i < 10000; i++) c.stdout.write(delta);
        c.stdout.write(lines); c.emit('close', 0);
        expect(await running.result).toMatchObject({ success: true });
    });
});
