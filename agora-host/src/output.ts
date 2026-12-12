import type { Result } from './types.js';
import { detectSignals } from './signals.js';
import { claudeUsage, codexTurnUsage, mergeUsage, type ModelUsage } from './usage.js';

const numeric = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
function sumUsage(usage: unknown, keys: string[]): number | null {
    if (!usage || typeof usage !== 'object') return null;
    const u = usage as Record<string, unknown>;
    if (!numeric(u.input_tokens) || !numeric(u.output_tokens)) return null;
    const values = keys.map(k => u[k] ?? 0);
    if (!values.every(numeric)) return null;
    const total = values.reduce((a, b) => a + b, 0);
    return Number.isSafeInteger(total) ? total : null;
}
function summary(value: unknown): string | null {
    if (typeof value === 'string' && value.trim() === '[pass]') return '[pass]';
    if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return null; } }
    return value && typeof value === 'object' && typeof (value as { summary?: unknown }).summary === 'string'
        ? (value as { summary: string }).summary.slice(0, 16000) : null;
}
export function parseOutput(adapter: 'codex' | 'claude', stdout: string, exitCode: number | null, sandbox?: string, lurk = false): Result {
    const changedPaths = new Set<string>();
    let nativeSessionId: string | null = null; let tokensUsed: number | null = null; let final: string | null = null; let success = false;
    // The same tokens by model and kind, for pricing; left out when a turn gave no split (usage.ts)
    let usage: ModelUsage[] | undefined; let split = true;
    try {
        if (adapter === 'claude') {
            const events: any[] = [];
            let invalid = false;
            for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
                try { events.push(JSON.parse(line)); } catch { invalid = true; break; }
            }
            const r = [...events].reverse().find((e: any) => e.type === 'result') ?? {};
            const messages = new Map<string, number>();
            for (const [index, e] of events.entries()) {
                if (e.type === 'assistant') {
                    const usage = sumUsage(e.message?.usage, ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']);
                    if (usage !== null) messages.set(e.message?.id ?? String(index), usage);
                }
            }
            if (messages.size) tokensUsed = [...messages.values()].reduce((a, b) => a + b, 0);
            usage = claudeUsage(events);
            nativeSessionId = typeof r.session_id === 'string' ? r.session_id : null;
            tokensUsed = sumUsage(r.usage, ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens', 'output_tokens']) ?? tokensUsed;
            final = summary(r.structured_output ?? r.result);
            success = !invalid && r.type === 'result' && r.subtype === 'success' && r.is_error === false && (final !== null || lurk);
        } else {
            for (const line of stdout.split(/\r?\n/).filter(Boolean)) {
                const e = JSON.parse(line);
                if (e.type === 'thread.started' && typeof e.thread_id === 'string') nativeSessionId = e.thread_id;
                if (e.type === 'item.completed' && e.item?.type === 'file_change' && e.item.status !== 'failed') {
                    for (const change of e.item.changes ?? [])
                        if (typeof change.path === 'string' && change.path.length > 0 && change.path.length <= 4096 && changedPaths.size < 1000) changedPaths.add(change.path);
                }
                if (e.type === 'item.completed' && e.item?.type === 'agent_message') final = summary(e.item.text);
                if (e.type === 'turn.completed') {
                    const used = sumUsage(e.usage, ['input_tokens', 'output_tokens']);
                    tokensUsed = used === null ? null : (tokensUsed ?? 0) + used; success = true;
                    const turn = codexTurnUsage(e.usage);
                    if (turn) usage = mergeUsage(usage, [turn]); else split = false;
                }
                if (e.type === 'turn.failed') success = false;
            }
            success &&= final !== null || lurk;
        }
    } catch { success = false; }
    success &&= exitCode === 0;
    // Only for a finished process; heartbeats parse partial output just for usage
    const { deniedTools, rateLimit } = exitCode === null ? { deniedTools: [], rateLimit: null } : detectSignals(adapter, stdout, !success, sandbox);
    return { success, nativeSessionId, tokensUsed, ...(split && usage?.length ? { usage } : {}), summary: final === '[pass]' ? null : final, changedPaths: [...changedPaths], ...(success ? {} : { error: 'cli_failed_or_invalid_output' }),
        ...(deniedTools.length ? { deniedTools } : {}), ...(rateLimit ? { rateLimit } : {}) };
}
