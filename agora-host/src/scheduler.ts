import { performance } from 'node:perf_hooks';
import type { Config } from './config.js';
import { prepare, type Launch } from './adapters.js';
import { errorCode, fatalAuth, fenced, HttpError } from './client.js';
import { runTimeLimit, type Claim, type HostApi, type Result, type Verification } from './types.js';
import { mergeUsage, type ModelUsage } from './usage.js';
import { worktreeSnapshot, changedSince, type Runner, type RunningChild } from './process.js';
import { reconcileWorkspaces, recoverWorkspaceGitLocks, validateWorkspace, workspaceHead } from './workspaces.js';
import { GitLockError } from './git-owner.js';
import { attachRunImages } from './images.js';
import { HostConfigError, NON_RETRYABLE, TermsRefusal } from './terms.js';
import { planLoop } from './siwc/requests.js';
import { boxLoginLoop } from './box-login.js';
import { ACP_FATAL } from './acp/session.js';
import { snapshotTree, checkpoint, commitRun, executeReview, type Checkpoint } from './review.js';
import { verifyPrompt } from './prompt.js';
import { AGENT_TAIL, NOTICE_TAIL, runVerify, verifyArgv } from './verify.js';
import { runPreview } from './preview.js';
import { runGithub } from './github.js';
import { cardAsker } from './siwc/approvals.js';
import { executeSessionCommand } from './session-commands.js';
import { Streamer, type StreamSink } from './stream.js';

interface Active {
    claim: Claim; child?: RunningChild; stop?: string; noReport: boolean; done: Promise<void>;
    /** Stops a running verify command (verify.ts). */
    verifyAbort?: AbortController;
    /** Tokens of earlier turns in this run (verify fix turns), added to the current child's. */
    tokenBase: number;
    /** The split of those earlier turns' tokens, when they reported one (usage.ts) */
    usageBase?: ModelUsage[];
    /** Live output sink, when on (stream.ts); the verify fix turns use it too. */
    stream?: StreamSink;
}
export interface SchedulerOptions {
    now?: () => number; tickMs?: number; safetyMs?: number; commandPollMs?: number;
    prepare?: (config: Config, claim: Claim, prompt?: string, active?: ReadonlySet<string>) => Promise<Launch>;
    /** Runs a verify command; tests replace it (verify.ts runVerify). */
    runVerify?: typeof runVerify;
    log?: (code: string) => void;
    /** Replaces how session commands run; tests use it (session-commands.ts). */
    commandDeps?: import('./session-commands.js').CommandDeps;
}
const empty: Result = { success: false, nativeSessionId: null, tokensUsed: null, summary: null };

export class Scheduler {
    private active = new Map<string, Active>();
    private stopping = false;
    private abort = new AbortController();
    private now: () => number;
    private log: (code: string) => void;
    private safetyMs: number;
    constructor(private config: Config, private api: HostApi, private runner: Runner, private options: SchedulerOptions = {}) {
        this.now = options.now ?? (() => performance.now());
        this.log = options.log ?? (() => {}); this.safetyMs = options.safetyMs ?? 10000;
    }
    get size() { return this.active.size; }
    async stop(): Promise<void> {
        this.stopping = true; this.abort.abort();
        await Promise.all([...this.active.values()].map(async a => {
            a.stop ??= 'host_stopped'; a.noReport = true; a.verifyAbort?.abort();
            try { await a.child?.kill(); } catch { this.log('process_tree_kill_failed'); }
        }));
    }
    async drain(): Promise<void> { await Promise.all([...this.active.values()].map(a => a.done)); }
    submit(claim: Claim, sentAt: number): Promise<void> {
        if (this.stopping) return Promise.resolve();
        if (this.active.has(claim.session.id)) {
            // Do not spawn a second child or mutate either conflicting lease.
            this.log('duplicate_session_claim'); return this.stop();
        }
        const a: Active = { claim, noReport: false, done: Promise.resolve(), tokenBase: 0 };
        this.active.set(claim.session.id, a);
        a.done = this.execute(a, sentAt).finally(() => { this.active.delete(claim.session.id); });
        return a.done;
    }
    private async execute(a: Active, sentAt: number): Promise<void> {
        const { claim } = a;
        let deadline = sentAt + claim.run.leaseSeconds * 1000 - this.safetyMs;
        // No run time limit: the run ends when the CLI exits, the owner ends or shelves the session
        // (a heartbeat answers cancel), or the lease is lost. Nothing stops it by the clock.
        const limit = runTimeLimit(claim.run);
        const timeout = limit === null ? Infinity : this.now() + limit * 1000;
        let nextHeartbeat = this.now() + claim.run.heartbeatSeconds * 1000;
        let launch: Launch | undefined; let beat: Promise<void> | undefined;
        let result: Result | undefined; let finished = false;
        let beforeTree: string | undefined, savedCheckpoint: Checkpoint | undefined;
        let interval: ReturnType<typeof setInterval> | undefined;
        const beatAbort = new AbortController();
        // Live output (docs/live-output.md): on unless the owner turned it off for this agent. Never
        // retried and never fatal: an older server's 404 or a finished run's 409 just stops it.
        const streamAbort = new AbortController();
        const streamer = claim.profile.liveOutput && this.api.stream
            ? new Streamer(events => this.api.stream!(claim, events, streamAbort.signal), this.log) : null;
        const stopChild = async (reason: string, noReport = false) => {
            a.stop ??= reason; a.noReport ||= noReport; a.verifyAbort?.abort();
            try { await a.child?.kill(); } catch { a.noReport = true; this.log('process_tree_kill_failed'); await this.stop(); }
        };
        const tick = () => {
            if (this.stopping) { void stopChild('host_stopped', true); return; }
            if (this.now() >= deadline) { void stopChild('lease_deadline', true); return; }
            if (this.now() >= timeout) { void stopChild('run_timeout'); return; }
            if (a.stop || beat || this.now() < nextHeartbeat) return;
            const started = this.now(); nextHeartbeat = started + claim.run.heartbeatSeconds * 1000;
            const used = a.child?.tokensUsed?.();
            // The split by model and kind rides along only when there is one (an older server ignores it)
            const split = mergeUsage(a.usageBase, a.child?.usage?.());
            const total = a.tokenBase ? a.tokenBase + (used ?? 0) : used;
            beat = (split?.length ? this.api.heartbeat(claim, beatAbort.signal, total, a.child?.progress?.(), split) : this.api.heartbeat(claim, beatAbort.signal, total, a.child?.progress?.())).then(async response => {
                if (response.cancel) await stopChild('cancelled');
                else if (!a.stop) deadline = started + claim.run.leaseSeconds * 1000 - this.safetyMs;
            }).catch(async err => {
                if (fatalAuth(err)) { a.noReport = true; await this.stop(); }
                else if (fenced(err)) await stopChild('claim_lost', true);
                else if (err instanceof HttpError && err.status < 500) await stopChild('heartbeat_rejected', true);
                // Network/5xx: the independent watchdog still enforces the last confirmed deadline.
            }).finally(() => { beat = undefined; });
        };
        try {
            if (deadline <= this.now()) return;
            interval = setInterval(tick, this.options.tickMs ?? 100);
            launch = await (this.options.prepare ?? prepare)(this.config, claim, undefined, new Set(this.active.keys()));
            if (launch.unknownPresets?.length) this.log('unknown_tool_preset');
            if (this.stopping || a.stop || this.now() >= deadline) return;
            // Codex reports its file changes; Claude and ACP agents are compared against the disk
            const snapshot = launch.adapter === 'claude' || !!launch.acp;
            const before = snapshot ? await worktreeSnapshot(launch.cwd) : null;
            if (launch.workspace) beforeTree = await snapshotTree(launch.workspace);
            if (this.stopping || a.stop || this.now() >= deadline) return;
            // Codex app-server approvals outside the rules wait for a tool-request card (#93)
            if (launch.appServer) launch.appServer.ask = cardAsker(this.api, claim, { waitMs: (this.config.approvalWaitSeconds ?? 300) * 1000 });
            if (streamer) { launch.stream = streamer.emit; a.stream = streamer.emit; }
            a.child = this.runner.start(launch);
            result = await a.child.result; finished = true;
            if (snapshot) {
                if (launch.workspace) await validateWorkspace(launch.workspace);
                result.changedPaths = [...new Set([...changedSince(before, await worktreeSnapshot(launch.cwd)), ...(result.changedPaths ?? [])])].slice(0, 1000);
            }
            // Verify before yield: only after a successful run that changed files
            if (claim.verify && result.success && !launch.lurk && result.changedPaths?.length && !a.stop && !this.stopping)
                result = await this.verify(a, launch, result, before, () => timeout - this.now());
            // Keep the lease watchdog/heartbeats alive while attachments upload. A bad
            // reference must not lose a successful CLI result or trigger another agent turn.
            if (!a.stop && !this.stopping && !a.noReport) {
                try { await attachRunImages(this.api, claim, launch.cwd,
                    AbortSignal.any([this.abort.signal, AbortSignal.timeout(Math.max(1, Math.ceil(deadline - this.now())))]), this.log, launch.tempDir); }
                catch (err) {
                    if (fatalAuth(err)) { a.noReport = true; await this.stop(); }
                    else if (fenced(err)) a.noReport = true;
                    else this.log(`image_discovery_failed ${errorCode(err)}`);
                }
            }
        } catch (err) {
            // A provider-terms refusal is reported by its own code and never retried
            result = { ...empty, error: err instanceof TermsRefusal ? err.code : 'host_launch_failed',
                // A HostConfigError's message is fixed text (e.g. a Devin worktree with .devin/), safe to show
                ...(err instanceof HostConfigError ? { errorMessage: err.message } : {}) };
            if (err instanceof TermsRefusal) this.log(err.code);
            if (err instanceof HostConfigError) this.log('host_config_refused');
            // Every preview range belongs to a running session: never take one away, refuse this run
            if (err instanceof Error && err.message === 'preview_ports_exhausted') this.log('preview_ports_exhausted');
            if (err instanceof Error && err.message === 'process_tree_kill_failed') {
                a.noReport = true; this.log('process_tree_kill_failed'); await this.stop();
            }
        }
        finally {
            if (finished && launch?.workspace && beforeTree) {
                try { savedCheckpoint = await checkpoint(launch.workspace, claim.run.id, beforeTree); }
                catch { this.log('checkpoint_failed'); }
                // The host commits for the agent; its sandbox can't write the shared .git (#113)
                if (result?.success && !launch.lurk) {
                    try { await commitRun(launch.workspace, { name: claim.profile.name, botId: claim.profile.botId }, result.summary); }
                    catch { this.log('auto_commit_failed'); }
                }
            }
            if (interval) clearInterval(interval);
            // Send the last live output before the run is reported (the server drops it at the report)
            if (streamer) {
                const give = setTimeout(() => streamAbort.abort(), 2000);
                try { await streamer.stop(); } catch { /* ephemeral */ } finally { clearTimeout(give); streamAbort.abort(); }
            }
            // Finish any heartbeat before reporting; no post-completion heartbeat race.
            beatAbort.abort(); await beat;
            if (!a.noReport && !this.stopping && this.now() < deadline && result) {
                const reportAbort = AbortSignal.timeout(Math.max(1, Math.ceil(deadline - this.now())));
                try {
                    if (finished && result.success) {
                        // A failed branch check (e.g. the agent switched branches) must not lose the completion.
                        let head = {};
                        if (launch?.workspace) { try { head = await workspaceHead(launch.workspace); } catch { this.log('workspace_head_failed'); } }
                        await this.api.complete(claim, { claimToken: claim.run.claimToken, nativeSessionId: result.nativeSessionId,
                            ...(savedCheckpoint ? { checkpoint: savedCheckpoint } : {}),
                            tokensUsed: result.tokensUsed, ...(result.usage?.length ? { usage: result.usage } : {}), summary: result.summary, changedPaths: result.changedPaths, ...head,
                            ...(result.deniedTools?.length ? { deniedTools: result.deniedTools } : {}),
                            ...(result.verification ? { verification: result.verification } : {}) }, reportAbort);
                    } else {
                        // A rate limit puts the session to sleep server-side instead of spending a retry (#87)
                        const rateLimited = !a.stop && finished && !!result.rateLimit;
                        await this.api.fail(claim, { claimToken: claim.run.claimToken, error: a.stop ?? (rateLimited ? 'rate_limited' : result.error ?? 'cli_failed'),
                            ...(savedCheckpoint ? { checkpoint: savedCheckpoint } : {}),
                            message: rateLimited ? 'The CLI hit its rate limit' : result.errorMessage ?? 'Agent run did not complete', tokensUsed: result.tokensUsed, ...(result.usage?.length ? { usage: result.usage } : {}), changedPaths: result.changedPaths,
                            retryable: a.stop !== 'cancelled' && !NON_RETRYABLE.has(result.error ?? '') && !ACP_FATAL.has(result.error ?? ''),
                            ...(result.deniedTools?.length ? { deniedTools: result.deniedTools } : {}),
                            ...(rateLimited ? { rateLimit: result.rateLimit } : {}) }, reportAbort);
                    }
                } catch (err) {
                    if (fatalAuth(err)) await this.stop();
                    this.log(`${fenced(err) ? 'report_fenced' : 'report_failed'} ${errorCode(err)}`);
                }
            }
            try { await launch?.cleanup(); } catch { this.log('run_cleanup_failed'); }
        }
    }
    /**
     * Run the channel's verify command; on failure resume the same conversation with the
     * output as a follow-up turn, up to the channel's retry limit (docs/project-context.md).
     * The first turn already succeeded, so this always returns a successful result: a failed
     * fix turn or a failing command ends up in `verification`, never as a failed run.
     */
    private async verify(a: Active, first: Launch, result: Result, before: Map<string, string> | null, remainingMs: () => number): Promise<Result> {
        const { claim } = a; const spec = claim.verify!;
        const local = this.config.profiles[claim.profile.name];
        const argv = local ? verifyArgv(local, spec.command) : null;
        let current = result, tokens = result.tokensUsed, attempts = 0;
        // The split is kept only while every turn so far reported one; a turn with a bare total makes the whole run a bare total
        let usage = result.usage, split = !!result.usage?.length || result.tokensUsed === null;
        const changed = new Set(result.changedPaths ?? []), denied = new Set(result.deniedTools ?? []);
        const done = (v: Omit<Verification, 'command' | 'attempts'>): Result => ({
            ...current, success: true, tokensUsed: tokens, usage: split && usage?.length ? usage : undefined, changedPaths: [...changed].slice(0, 1000),
            ...(denied.size ? { deniedTools: [...denied] } : {}), verification: { command: spec.command, attempts, ...v },
        });
        if (!local || !argv) { this.log('verify_not_allowed'); return done({ status: 'skipped', reason: 'not_allowed' }); }
        const abort = new AbortController(); a.verifyAbort = abort;
        try {
            for (;;) {
                const timeoutMs = Math.max(1, Math.min(local.verify!.timeoutSeconds * 1000, remainingMs()));
                const out = await (this.options.runVerify ?? runVerify)(argv, first.cwd, timeoutMs, abort.signal);
                if (a.stop || this.stopping) return done({ status: 'skipped', reason: 'stopped' });
                if (out.spawnFailed) return done({ status: 'skipped', reason: 'spawn_failed' });
                if (out.passed) return done({ status: 'passed', exitCode: 0 });
                const failed = { status: 'failed' as const, exitCode: out.exitCode, output: out.output.slice(-NOTICE_TAIL), ...(out.timedOut ? { reason: 'timeout' } : {}) };
                if (attempts >= spec.maxRetries) return done(failed);
                if (!current.nativeSessionId) return done({ ...failed, reason: 'no_session' });
                attempts++;
                const resumed = { ...claim, session: { ...claim.session, nativeSessionId: current.nativeSessionId } };
                let next: Launch;
                try { next = await (this.options.prepare ?? prepare)(this.config, resumed,
                    verifyPrompt(claim, attempts, spec.command, out.exitCode, out.timedOut, out.output.slice(-AGENT_TAIL)), new Set(this.active.keys())); }
                catch { return done({ ...failed, reason: 'fix_turn_failed' }); }
                let r: Result;
                try {
                    if (a.stop || this.stopping) return done({ status: 'skipped', reason: 'stopped' });
                    a.tokenBase = tokens ?? 0;
                    a.usageBase = split ? usage : undefined;
                    if (a.stream) next.stream = a.stream;
                    a.child = this.runner.start(next);
                    r = await a.child.result;
                } finally { try { await next.cleanup(); } catch { this.log('run_cleanup_failed'); } }
                if (next.adapter === 'claude' || next.acp) {
                    if (first.workspace) await validateWorkspace(first.workspace);
                    r.changedPaths = [...new Set([...changedSince(before, await worktreeSnapshot(first.cwd)), ...(r.changedPaths ?? [])])].slice(0, 1000);
                }
                for (const p of r.changedPaths ?? []) changed.add(p);
                for (const t of r.deniedTools ?? []) denied.add(t);
                if (r.tokensUsed !== null) tokens = (tokens ?? 0) + r.tokensUsed;
                if (r.usage?.length) usage = mergeUsage(usage, r.usage); else if (r.tokensUsed !== null) split = false;
                if (!r.success || a.stop) return done({ ...failed, reason: 'fix_turn_failed' });
                current = { ...r, summary: r.summary ?? current.summary };
            }
        } finally { a.verifyAbort = undefined; }
    }
    private pause(ms: number) {
        return new Promise<void>(resolve => {
            const end = () => { clearTimeout(timer); resolve(); };
            const timer = setTimeout(() => { this.abort.signal.removeEventListener('abort', end); resolve(); }, ms);
            this.abort.signal.addEventListener('abort', end, { once: true });
        });
    }
    /**
     * Workspace commands poll on their own loop so a phone diff doesn't wait behind the 25s
     * run long poll. The server serialises commands and runs per session.
     */
    private async commandLoop(): Promise<void> {
        const api = this.api;
        if (!api.claimWorkspaceCommand || !api.workspaceCommandResult) return;
        while (!this.stopping) {
            try {
                const cmd = await api.claimWorkspaceCommand(this.abort.signal);
                if (!cmd) { await this.pause(this.options.commandPollMs ?? 2000); continue; }
                let success = false, result: object;
                try {
                    const local = this.config.profiles[cmd.profile];
                    // commit_check only reads the repository, so a running session does not block it
                    if (!local || (cmd.action !== 'commit_check' && this.active.has(cmd.sessionId))) throw new Error('session_busy_or_profile_unavailable');
                    result = await executeReview(local, cmd); success = true;
                } catch (err) {
                    // Git/gh errors contain local paths and command output. Send only known codes.
                    const code = err instanceof Error ? err.message : '';
                    result = { error: /^[a-z][a-z_]{0,100}$/.test(code) ? code : 'workspace_command_failed',
                        ...(err instanceof GitLockError ? { message: err.detail } : {}) };
                    if (code === 'process_tree_kill_failed') await this.stop();
                }
                await api.workspaceCommandResult(cmd, success, result, this.abort.signal);
            } catch (err) {
                if (fatalAuth(err)) { this.log(`host_auth_rejected ${errorCode(err)}`); await this.stop(); }
                // An older server without the command queue: leave runs working, stop polling.
                else if (err instanceof HttpError && err.status === 404) { this.log('workspace_commands_unsupported'); return; }
                else if (!this.stopping) { this.log(`workspace_command_failed ${errorCode(err)}`); await this.pause(2000); }
            }
        }
    }
    /**
     * Browser previews poll on a loop of their own: an agent asks for one mid-run and waits
     * for it, so it must not queue behind run claims or workspace commands.
     */
    private async previewLoop(): Promise<void> {
        const api = this.api;
        if (!api.claimPreview || !api.previewResult) return;
        while (!this.stopping) {
            try {
                const cmd = await api.claimPreview(this.abort.signal);
                if (!cmd) { await this.pause(this.options.commandPollMs ?? 2000); continue; }
                // Ends well inside the server's 90s lease, leaving time for the upload
                const outcome = await runPreview(this.config, cmd, new Set(this.active.keys()), AbortSignal.any([this.abort.signal, AbortSignal.timeout(45000)]));
                if (!outcome.success) this.log(`preview_${outcome.error}`);
                await api.previewResult(cmd, outcome, this.abort.signal);
            } catch (err) {
                if (fatalAuth(err)) { this.log(`host_auth_rejected ${errorCode(err)}`); await this.stop(); }
                // An older server without previews: stop polling for them
                else if (err instanceof HttpError && err.status === 404) { this.log('previews_unsupported'); return; }
                else if (!this.stopping) { this.log(`preview_failed ${errorCode(err)}`); await this.pause(2000); }
            }
        }
    }
    /**
     * GitHub issues bridge (github.ts): issue lists for the picker and status comments on a
     * card's issue, on a loop of their own so a list doesn't wait behind runs or reviews.
     */
    private async githubLoop(): Promise<void> {
        const api = this.api;
        if (!api.claimGithubCommand || !api.githubCommandResult) return;
        while (!this.stopping) {
            try {
                const cmd = await api.claimGithubCommand(this.abort.signal);
                if (!cmd) { await this.pause(this.options.commandPollMs ?? 2000); continue; }
                let success = false, result;
                try { result = await runGithub(cmd, undefined, AbortSignal.any([this.abort.signal, AbortSignal.timeout(70000)])); success = true; }
                catch (err) {
                    const code = err instanceof Error ? err.message : '';
                    result = { error: /^[a-z][a-z_]{0,100}$/.test(code) ? code : 'github_command_failed' };
                    this.log(`github_${result.error}`);
                }
                // A command gone from the server (its channel deleted) is no reason to stop polling
                try { await api.githubCommandResult(cmd, success, result, this.abort.signal); }
                catch (err) { if (!(err instanceof HttpError && (err.status === 404 || err.status === 409))) throw err; this.log('github_result_rejected'); }
            } catch (err) {
                if (fatalAuth(err)) { this.log(`host_auth_rejected ${errorCode(err)}`); await this.stop(); }
                // An older server without the bridge: stop polling for it
                else if (err instanceof HttpError && err.status === 404) { this.log('github_commands_unsupported'); return; }
                else if (!this.stopping) { this.log(`github_command_failed ${errorCode(err)}`); await this.pause(2000); }
            }
        }
    }
    /**
     * Commands sent to an agent from Agora (session-commands.ts): compact and the like, run on the
     * agent's conversation between wakes. Their own loop, so one doesn't wait behind a run claim.
     * The server hands one out only while no run is claimed for the session.
     */
    private async sessionCommandLoop(): Promise<void> {
        const api = this.api;
        if (!api.claimSessionCommand || !api.sessionCommandResult) return;
        while (!this.stopping) {
            try {
                const cmd = await api.claimSessionCommand(this.abort.signal);
                if (!cmd) { await this.pause(this.options.commandPollMs ?? 2000); continue; }
                const outcome = this.active.has(cmd.sessionId)
                    ? { success: false, result: { error: 'session_busy' } }
                    : await executeSessionCommand(this.config, cmd, AbortSignal.any([this.abort.signal, AbortSignal.timeout(150000)]), this.options.commandDeps);
                if (!outcome.success) this.log(`session_command_${outcome.result.error ?? 'failed'}`);
                // A command gone from the server (its session ended) is no reason to stop polling
                try { await api.sessionCommandResult(cmd, outcome.success, outcome.result, this.abort.signal); }
                catch (err) { if (!(err instanceof HttpError && (err.status === 404 || err.status === 409))) throw err; this.log('session_command_result_rejected'); }
            } catch (err) {
                if (fatalAuth(err)) { this.log(`host_auth_rejected ${errorCode(err)}`); await this.stop(); }
                // An older server without session commands: stop polling for them
                else if (err instanceof HttpError && err.status === 404) { this.log('session_commands_unsupported'); return; }
                else if (!this.stopping) { this.log(`session_command_failed ${errorCode(err)}`); await this.pause(2000); }
            }
        }
    }
    async run(): Promise<void> {
        let nextReconcile = 0;
        await recoverWorkspaceGitLocks(this.config, this.log);
        const commands = this.commandLoop(), previews = this.previewLoop(), github = this.githubLoop(), sessionCommands = this.sessionCommandLoop();
        // Settings → Agents "Continue with ChatGPT": sign-ins run on this machine (siwc/requests.ts)
        const plans = planLoop(this.config, this.api, { signal: this.abort.signal, log: this.log, pause: ms => this.pause(ms), stopping: () => this.stopping });
        // Agent boxes: Log in runs the CLI's own login inside the box (box-login.ts); box mode only
        const logins = boxLoginLoop(this.config, this.api, { signal: this.abort.signal, log: this.log, pause: ms => this.pause(ms), stopping: () => this.stopping });
        while (!this.stopping) {
            try {
                if (this.now() >= nextReconcile) {
                    await reconcileWorkspaces(this.config, this.api, new Set(this.active.keys()), this.log);
                    nextReconcile = this.now() + 60000;
                }
                if (this.size >= this.config.maxConcurrent) {
                    await Promise.race([...this.active.values()].map(a => a.done).concat(new Promise<void>(r => setTimeout(r, 1000)))); continue;
                }
                const delivery = await this.api.claim(this.abort.signal);
                if (delivery && !this.stopping) void this.submit(delivery.claim, delivery.sentAt);
            } catch (err) {
                if (fatalAuth(err)) { this.log(`host_auth_rejected ${errorCode(err)}`); await this.stop(); }
                else if (!this.stopping) {
                    this.log(`claim_failed ${errorCode(err)}`);
                    await new Promise<void>(resolve => {
                        const end = () => { clearTimeout(timer); resolve(); };
                        const timer = setTimeout(() => { this.abort.signal.removeEventListener('abort', end); resolve(); }, 1000);
                        this.abort.signal.addEventListener('abort', end, { once: true });
                    });
                }
            }
        }
        await commands; await previews; await github; await sessionCommands;
        await plans; await logins;
        await this.drain();
    }
}
