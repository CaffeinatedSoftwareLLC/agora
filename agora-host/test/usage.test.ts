import { describe, expect, it } from 'vitest';
import { parseOutput } from '../src/adapters.js';
import { acpUsage, claudeUsage, codexTurnUsage, mergeUsage } from '../src/usage.js';

/** Token use split by model and kind, for the server to price (src/usage.ts). A split is reported only when the CLI gave one. */

const line = (o: unknown) => JSON.stringify(o);

describe('Claude Code', () => {
    const assistant = (id: string, model: string, usage: object) => ({ type: 'assistant', message: { id, model, usage } });
    const result = (extra: object = {}) => ({ type: 'result', subtype: 'success', is_error: false, session_id: 's1', result: '{"summary":"ok"}',
        usage: { input_tokens: 30, output_tokens: 20, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 }, ...extra });

    it('uses the result\'s per-model report when there is one, subagent models included', () => {
        const out = parseOutput('claude', [
            line(assistant('m1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5 })),
            line(result({ modelUsage: {
                'claude-sonnet-5-5': { inputTokens: 30, outputTokens: 20, cacheReadInputTokens: 400, cacheCreationInputTokens: 50, costUSD: 0.01 },
                'claude-haiku-5-5': { inputTokens: 7, outputTokens: 3, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
            } })),
        ].join('\n'), 0);
        expect(out.tokensUsed).toBe(500);
        expect(out.usage).toEqual([
            { model: 'claude-sonnet-5-5', inputTokens: 30, outputTokens: 20, cachedInputTokens: 400, cacheWriteTokens: 50 },
            { model: 'claude-haiku-5-5', inputTokens: 7, outputTokens: 3, cachedInputTokens: 0, cacheWriteTokens: 0 },
        ]);
    });

    it('otherwise adds up the assistant messages by model, each message once', () => {
        const events = [
            assistant('m1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }),
            // The same message, streamed again with the same usage
            assistant('m1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 100 }),
            assistant('m2', 'claude-sonnet-5-5', { input_tokens: 4, output_tokens: 6, cache_creation_input_tokens: 9 }),
            assistant('m3', 'claude-haiku-5-5', { input_tokens: 1, output_tokens: 2 }),
        ];
        expect(claudeUsage(events)).toEqual([
            { model: 'claude-sonnet-5-5', inputTokens: 14, outputTokens: 11, cachedInputTokens: 100, cacheWriteTokens: 9 },
            { model: 'claude-haiku-5-5', inputTokens: 1, outputTokens: 2, cachedInputTokens: 0, cacheWriteTokens: 0 },
        ]);
    });

    it('reports no split when nothing carried one', () => {
        expect(claudeUsage([{ type: 'system' }, { type: 'result', subtype: 'success' }])).toBeUndefined();
        expect(parseOutput('claude', line({ type: 'result', subtype: 'success', is_error: false, result: '{"summary":"ok"}' }), 0).usage).toBeUndefined();
    });

    it('a heartbeat on partial output sees the split so far', () => {
        const partial = line(assistant('m1', 'claude-sonnet-5-5', { input_tokens: 10, output_tokens: 5 })) + '\n';
        expect(parseOutput('claude', partial, null).usage).toEqual([{ model: 'claude-sonnet-5-5', inputTokens: 10, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 }]);
    });
});

describe('Codex', () => {
    it('takes the cached part off the input count, and names no model', () => {
        expect(codexTurnUsage({ input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 }))
            .toEqual({ model: null, inputTokens: 200, outputTokens: 50, cachedInputTokens: 800, cacheWriteTokens: 0 });
        expect(codexTurnUsage({ input_tokens: 10, cached_input_tokens: 11, output_tokens: 1 })).toBeNull();
        expect(codexTurnUsage({ output_tokens: 1 })).toBeNull();
    });

    it('adds its turns up; the total keeps counting input and output as before', () => {
        const out = parseOutput('codex', [
            line({ type: 'thread.started', thread_id: 't1' }),
            line({ type: 'item.completed', item: { type: 'agent_message', text: '{"summary":"ok"}' } }),
            line({ type: 'turn.completed', usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 } }),
            line({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 5 } }),
        ].join('\n'), 0);
        expect(out.tokensUsed).toBe(1155);
        expect(out.usage).toEqual([{ model: null, inputTokens: 300, outputTokens: 55, cachedInputTokens: 800, cacheWriteTokens: 0 }]);
    });
});

describe('an ACP agent (Gemini CLI, opencode, oh-my-pi, Devin)', () => {
    it('a report with no cached tokens is its own split', () => {
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, totalTokens: 120 }, 'gemini-4-neon'))
            .toEqual({ model: 'gemini-4-neon', inputTokens: 100, outputTokens: 20, cachedInputTokens: 0, cacheWriteTokens: 0 });
        expect(acpUsage({ inputTokens: 100, outputTokens: 20 }, null)?.model).toBeNull();
    });

    it('the total says whether the cached tokens are inside the input count', () => {
        // Beside it
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 900, cachedWriteTokens: 30, totalTokens: 1050 }, 'm'))
            .toEqual({ model: 'm', inputTokens: 100, outputTokens: 20, cachedInputTokens: 900, cacheWriteTokens: 30 });
        // Inside it
        expect(acpUsage({ inputTokens: 1000, outputTokens: 20, cachedReadTokens: 900, totalTokens: 1020 }, 'm'))
            .toEqual({ model: 'm', inputTokens: 100, outputTokens: 20, cachedInputTokens: 900, cacheWriteTokens: 0 });
    });

    it('thinking counted beside the output is output', () => {
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, thoughtTokens: 70, totalTokens: 190 }, 'm'))
            .toEqual({ model: 'm', inputTokens: 100, outputTokens: 90, cachedInputTokens: 0, cacheWriteTokens: 0 });
        expect(acpUsage({ inputTokens: 100, outputTokens: 90, thoughtTokens: 70, totalTokens: 190 }, 'm')?.outputTokens).toBe(90);
    });

    it('gives no split when the numbers cannot be told apart', () => {
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 900 }, 'm')).toBeNull();
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, cachedReadTokens: 900, totalTokens: 777 }, 'm')).toBeNull();
        expect(acpUsage({ totalTokens: 50 }, 'm')).toBeNull();
        expect(acpUsage(null, 'm')).toBeNull();
    });
});

describe('adding turns up', () => {
    it('merges by model and leaves the inputs alone', () => {
        const a = [{ model: 'x', inputTokens: 1, outputTokens: 2, cachedInputTokens: 3, cacheWriteTokens: 4 }];
        const b = [{ model: 'x', inputTokens: 10, outputTokens: 20, cachedInputTokens: 30, cacheWriteTokens: 40 }, { model: null, inputTokens: 5, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 }];
        expect(mergeUsage(a, b)).toEqual([
            { model: 'x', inputTokens: 11, outputTokens: 22, cachedInputTokens: 33, cacheWriteTokens: 44 },
            { model: null, inputTokens: 5, outputTokens: 5, cachedInputTokens: 0, cacheWriteTokens: 0 },
        ]);
        expect(a[0].inputTokens).toBe(1);
        expect(mergeUsage(undefined, undefined)).toBeUndefined();
        expect(mergeUsage(undefined, b)).toEqual(b);
    });
});

describe('acpUsage: ambiguous reports', () => {
    it('thinking tokens with no total are not dropped: the total alone', () => {
        expect(acpUsage({ inputTokens: 100, outputTokens: 20, thoughtTokens: 70 }, 'm')).toBeNull();
    });
    it('thinking larger than the output cannot be "inside" it', () => {
        // in 1000, out 100, cached 200 beside, thought 200 inside? not possible (200 > 100); only "thought beside the output, cached inside the input" fits
        expect(acpUsage({ inputTokens: 1000, outputTokens: 100, cachedReadTokens: 200, thoughtTokens: 200, totalTokens: 1300 }, 'm'))
            .toEqual({ model: 'm', inputTokens: 800, outputTokens: 300, cachedInputTokens: 200, cacheWriteTokens: 0 });
    });
    it('two readings that both match the total: no split', () => {
        // beside: 100 + 100 + 200 = 400 ; inside: input 100 - 200 is impossible, so craft a real tie
        // in 500, out 100, read 200, thought 100 (<= out), total 800: beside+inside-out = 500+100+200 = 800; cached-in-input + thought beside = 500+200 = 700, no.
        expect(acpUsage({ inputTokens: 500, outputTokens: 100, cachedReadTokens: 200, thoughtTokens: 100, totalTokens: 800 }, 'm')).toMatchObject({ inputTokens: 500, outputTokens: 100 });
        // a genuine tie: in 300, out 100, read 100, thought 100, total 500: (in+out+read) = 500 with thought inside; (in-read)+(out+thought)+read = 500 with thought beside
        expect(acpUsage({ inputTokens: 300, outputTokens: 100, cachedReadTokens: 100, thoughtTokens: 100, totalTokens: 500 }, 'm')).toBeNull();
    });
});
