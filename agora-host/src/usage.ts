/**
 * Token use a CLI reported, split so the server can price it (src/lib/agent-usage.ts on the server).
 *
 * The four kinds never overlap: `inputTokens` is input that was neither read from the provider's
 * prompt cache nor written to it. Each CLI reports this differently, and the readers below do the
 * subtraction where the CLI's own "input" includes the cached part. A reader returns nothing when
 * the CLI gave no split it can trust: the run then reports its total alone, and the server books
 * it as unpriced. A split is never invented.
 */
export interface ModelUsage {
    /** The model as the CLI named it, or null when the CLI does not say (the server falls back to the profile's model) */
    model: string | null;
    inputTokens: number;
    outputTokens: number;
    cachedInputTokens: number;
    cacheWriteTokens: number;
}

const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:@/\[\]-]{0,99}$/;
export const modelName = (v: unknown): string | null => (typeof v === 'string' && MODEL.test(v) ? v : null);

/** Adds `b` to `a`, model by model. Undefined only when both are. */
export function mergeUsage(a: ModelUsage[] | undefined, b: ModelUsage[] | undefined): ModelUsage[] | undefined {
    if (!a?.length) return b?.length ? b.map(u => ({ ...u })) : a ?? b;
    if (!b?.length) return a.map(u => ({ ...u }));
    const out = new Map<string, ModelUsage>();
    for (const u of [...a, ...b]) {
        const key = u.model ?? '';
        const have = out.get(key);
        if (!have) { out.set(key, { ...u }); continue; }
        have.inputTokens += u.inputTokens; have.outputTokens += u.outputTokens;
        have.cachedInputTokens += u.cachedInputTokens; have.cacheWriteTokens += u.cacheWriteTokens;
    }
    return [...out.values()].slice(0, MAX_MODELS);
}
/** More models than this in one run is not a real report */
export const MAX_MODELS = 16;

/**
 * Claude Code, `--output-format stream-json`. Anthropic's `input_tokens` already leaves both
 * cache kinds out. The final `result` event's `modelUsage` covers every model the run used
 * (subagents too) when it is there; otherwise the assistant messages are added up by model, each
 * message once (a message is streamed in several events with the same id and the same usage).
 */
export function claudeUsage(events: any[]): ModelUsage[] | undefined {
    const result = [...events].reverse().find(e => e?.type === 'result');
    const byModel = result?.modelUsage;
    if (byModel && typeof byModel === 'object' && !Array.isArray(byModel)) {
        const out: ModelUsage[] = [];
        for (const [name, u] of Object.entries(byModel as Record<string, any>)) {
            const model = modelName(name);
            if (!model || !u || !count(u.inputTokens) || !count(u.outputTokens)) continue;
            out.push({ model, inputTokens: u.inputTokens, outputTokens: u.outputTokens,
                cachedInputTokens: count(u.cacheReadInputTokens) ? u.cacheReadInputTokens : 0,
                cacheWriteTokens: count(u.cacheCreationInputTokens) ? u.cacheCreationInputTokens : 0 });
        }
        if (out.length) return out.slice(0, MAX_MODELS);
    }
    const messages = new Map<string, ModelUsage>();
    for (const [index, e] of events.entries()) {
        if (e?.type !== 'assistant') continue;
        const u = e.message?.usage;
        if (!u || !count(u.input_tokens) || !count(u.output_tokens)) continue;
        messages.set(typeof e.message?.id === 'string' ? e.message.id : String(index), {
            model: modelName(e.message?.model), inputTokens: u.input_tokens, outputTokens: u.output_tokens,
            cachedInputTokens: count(u.cache_read_input_tokens) ? u.cache_read_input_tokens : 0,
            cacheWriteTokens: count(u.cache_creation_input_tokens) ? u.cache_creation_input_tokens : 0,
        });
    }
    let out: ModelUsage[] | undefined;
    for (const u of messages.values()) out = mergeUsage(out, [u]);
    return out;
}

/**
 * Codex, `exec --json`: one `turn.completed` per turn. OpenAI's `input_tokens` includes
 * `cached_input_tokens`, so the cached part is taken off. Codex reports no cache writes and does
 * not name the model in these events.
 */
export function codexTurnUsage(usage: any): ModelUsage | null {
    if (!usage || !count(usage.input_tokens) || !count(usage.output_tokens)) return null;
    const cached = count(usage.cached_input_tokens) ? usage.cached_input_tokens : 0;
    if (cached > usage.input_tokens) return null;
    return { model: null, inputTokens: usage.input_tokens - cached, outputTokens: usage.output_tokens, cachedInputTokens: cached, cacheWriteTokens: 0 };
}

/**
 * An ACP `session/prompt` response's `usage`. The protocol names `inputTokens`, `outputTokens`,
 * `cachedReadTokens`, `cachedWriteTokens` and `totalTokens`, and does not say whether the input
 * count includes the cached ones. The total settles it: when it equals all four added up, the
 * kinds are separate; when it equals input plus output, the cached ones are inside the input
 * count and are taken off. Anything else is not a split this host can stand behind, and the run
 * reports its total alone.
 */
export function acpUsage(usage: any, model: string | null): ModelUsage | null {
    if (!usage || typeof usage !== 'object' || !count(usage.inputTokens) || !count(usage.outputTokens)) return null;
    const read = count(usage.cachedReadTokens) ? usage.cachedReadTokens : 0;
    const write = count(usage.cachedWriteTokens) ? usage.cachedWriteTokens : 0;
    // Thinking is output. Some agents count it inside `outputTokens`, some beside it (`thoughtTokens`); the total says which.
    const thought = count(usage.thoughtTokens) ? usage.thoughtTokens : 0;
    const total = count(usage.totalTokens) ? usage.totalTokens : null;
    const make = (input: number, output: number): ModelUsage => ({ model: modelName(model), inputTokens: input, outputTokens: output, cachedInputTokens: read, cacheWriteTokens: write });
    if (read + write === 0 && thought === 0) return make(usage.inputTokens, usage.outputTokens);
    if (total === null) return null;
    // Every reading of the numbers that adds up to the total; a split is given only when exactly one does
    const candidates: ModelUsage[] = [];
    const outputs = [usage.outputTokens, ...(thought > 0 ? [usage.outputTokens + thought] : [])];
    // "Thinking is inside the output" is the first reading: it needs thought <= output, and the output stays as it is
    if (thought > usage.outputTokens) outputs.shift();
    for (const output of outputs) {
        if (total === usage.inputTokens + output + read + write) candidates.push(make(usage.inputTokens, output));
        if (read + write > 0 && total === usage.inputTokens + output && read + write <= usage.inputTokens) candidates.push(make(usage.inputTokens - read - write, output));
    }
    const distinct = candidates.filter((x, i) => candidates.findIndex(y => y.inputTokens === x.inputTokens && y.outputTokens === x.outputTokens) === i);
    return distinct.length === 1 ? distinct[0] : null;
}
