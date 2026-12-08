import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { parseOutput, type Launch } from './adapters.js';
import { startAppServer } from './siwc/appserver.js';
import type { Progress, Result } from './types.js';
import type { ModelUsage } from './usage.js';
import { startAcp } from './acp/session.js';
import { claudeStream, codexStream, lineSplitter } from './stream.js';

export interface RunningChild { result: Promise<Result>; kill(): Promise<void>; tokensUsed?(): number | null; usage?(): ModelUsage[] | undefined; progress?(): Progress | null }
export interface Runner { start(launch: Launch): RunningChild }

/** Stop a child and all its descendants, then wait for it to close. */
export async function killTree(child: ChildProcess, isClosed: () => boolean, closedEvent: Promise<void>): Promise<void> {
    try {
        if (process.platform === 'win32') {
            await promisify(execFile)(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
                ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 });
        } else process.kill(-child.pid!, 'SIGKILL');
    } catch {
        if (!isClosed()) {
            child.kill('SIGKILL');
            // Root-only kill cannot establish that its descendants are gone.
            throw new Error('process_tree_kill_failed');
        }
    }
    let timer: ReturnType<typeof setTimeout>;
    try {
        await Promise.race([closedEvent, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error('process_tree_close_timeout')), 5000); })]);
    } finally { clearTimeout(timer!); }
}

export class ProcessRunner implements Runner {
    start(launch: Launch): RunningChild {
        // auth "siwc": a JSON-RPC conversation with codex app-server, not a one-shot exec
        if (launch.appServer) return startAppServer(launch as Launch & { appServer: NonNullable<Launch['appServer']> });
        // protocol "acp": a JSON-RPC conversation with the agent, not one headless CLI turn
        if (launch.acp) return startAcp(launch as Launch & { acp: NonNullable<Launch['acp']> });
        const adapter = launch.adapter;
        if (adapter === 'gemini') throw new Error('gemini_requires_acp');
        if (adapter === 'opencode') throw new Error('opencode_requires_acp');
        if (adapter === 'omp') throw new Error('omp_requires_acp');
        if (adapter === 'devin') throw new Error('devin_requires_acp');
        const child = spawn(launch.executable, launch.args, {
            cwd: launch.cwd, env: launch.env, shell: false, windowsHide: true,
            detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = ''; let size = 0; let closed = false; let overflow = false;
        let killed: Promise<void> | undefined;
        let notifyClose!: () => void;
        const closedEvent = new Promise<void>(resolve => { notifyClose = resolve; });
        const result = new Promise<Result>((resolve, reject) => {
            child.on('error', () => resolve({ success: false, nativeSessionId: null, summary: null, tokensUsed: null, error: 'spawn_failed' }));
            child.stdout.setEncoding('utf8');
            // Live output (stream.ts): parse the lines as they arrive. Claude's partial-message events
            // exist only for that, so they are never kept in stdout (they would fill its 8 MB limit)
            const parser = adapter === 'claude' ? claudeStream(launch.cwd) : codexStream(launch.cwd);
            const feed = lineSplitter(line => {
                if (launch.stream) { try { for (const e of parser.push(line)) launch.stream(e); } catch { /* a bad line is not a failed run */ } }
            });
            let pending = '';
            const keep = (text: string) => {
                size += Buffer.byteLength(text);
                if (size <= 8 * 1024 * 1024) stdout += text;
                else if (!overflow) { overflow = true; void kill().catch(() => reject(new Error('process_tree_kill_failed'))); }
            };
            child.stdout.on('data', (chunk: string) => {
                feed.push(chunk);
                if (adapter !== 'claude') { keep(chunk); return; }
                pending += chunk;
                if (pending.length > 8 * 1024 * 1024) { keep(pending); pending = ''; }
                const cut = pending.lastIndexOf('\n') + 1;
                if (cut === 0) return;
                const lines = pending.slice(0, cut).split('\n'); pending = pending.slice(cut);
                keep(lines.filter(l => l && !l.startsWith('{"type":"stream_event"')).map(l => `${l}\n`).join(''));
            });
            // Drain stderr, but never forward it: a CLI may echo secrets or user content.
            child.stderr.resume(); child.stdin.on('error', () => {});
            child.on('close', code => {
                closed = true; notifyClose();
                feed.end();
                if (pending && !pending.startsWith('{"type":"stream_event"')) keep(pending);
                pending = '';
                // A close caused by root-only fallback must not conceal failed tree termination.
                queueMicrotask(() => {
                    void (async () => {
                        try {
                            await killed;
                            resolve(overflow ? { success: false, nativeSessionId: null, summary: null, tokensUsed: null, error: 'output_limit' }
                                : parseOutput(adapter, stdout, code, launch.sandbox, launch.lurk));
                        } catch { reject(new Error('process_tree_kill_failed')); }
                        finally { stdout = ''; }
                    })();
                });
            });
        });
        const kill = (): Promise<void> => {
            if (closed || !child.pid) return Promise.resolve();
            killed ??= killTree(child, () => closed, closedEvent);
            return killed;
        };
        child.stdin.end(launch.stdin);
        const soFar = () => parseOutput(adapter, stdout.slice(0, stdout.lastIndexOf('\n') + 1), null);
        return { result, kill, tokensUsed: () => soFar().tokensUsed, usage: () => soFar().usage };
    }
}

const MAX_SNAPSHOT_FILE_BYTES = 16 * 1024 * 1024;

/** Compare dirty file contents, including files already dirty at launch and untracked files. */
export async function worktreeSnapshot(cwd: string): Promise<Map<string, string> | null> {
    try {
        const { stdout } = await promisify(execFile)('git',
            ['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', 'status', '--porcelain=v1', '-z', '--untracked-files=all'],
            { cwd, windowsHide: true, timeout: 10000, maxBuffer: 2 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
        const entries = stdout.split('\0');
        const snapshot = new Map<string, string>();
        for (let i = 0; i < entries.length; i++) {
            const entry = entries[i];
            if (!entry) continue;
            const path = entry.slice(3);
            const full = join(cwd, path);
            const info = await lstat(full).catch(() => null);
            let digest = 'deleted';
            if (info) {
                if (info.isSymbolicLink() || !info.isFile()) {
                    digest = 'nonfile';
                } else if (info.size > MAX_SNAPSHOT_FILE_BYTES) {
                    digest = `oversized:${info.size}`;
                } else {
                    const bytes = await readFile(full).catch(() => null);
                    digest = bytes ? createHash('sha256').update(bytes).digest('hex') : 'deleted';
                }
            }
            snapshot.set(path, entry.slice(0, 2) + digest);
            if (/[RC]/.test(entry.slice(0, 2))) { const old = entries[++i]; if (old) snapshot.set(old, 'renamed'); }
        }
        return snapshot;
    } catch { return null; }
}
export function changedSince(before: Map<string, string> | null, after: Map<string, string> | null): string[] {
    if (!before || !after) return [];
    return [...new Set([...before.keys(), ...after.keys()])].filter(p => p.length <= 4096 && before.get(p) !== after.get(p)).slice(0, 1000);
}
