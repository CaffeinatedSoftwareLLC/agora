import { guardedFetch } from '../../lib/guarded-fetch';
import type { Adapter, ChatRequest, ProviderCredentials, StreamCallbacks } from './types';
import { apiError, joinUrl, redirectError, refuseRedirect, sseJson, testConnectionWithTimeout } from './sse';

const DEFAULT_BASE = 'https://api.anthropic.com';

function headers(creds: ProviderCredentials): Record<string, string> {
    return {
        'Content-Type': 'application/json',
        'x-api-key': creds.apiKey ?? '',
        'anthropic-version': '2023-06-01',
    };
}

export const anthropicAdapter: Adapter = {
    id: 'anthropic',
    label: 'Anthropic (Claude)',
    capabilities: ['chat'],
    requiresApiKey: true,
    supportsBaseUrl: false,
    defaultBaseUrl: DEFAULT_BASE,
    defaultModels: { chat: 'claude-sonnet-5-5' },

    async streamChat(creds: ProviderCredentials, req: ChatRequest, callbacks: StreamCallbacks) {
        const body: Record<string, unknown> = {
            model: req.model,
            max_tokens: req.maxTokens ?? 4096,
            stream: true,
            messages: req.messages,
        };
        if (req.systemPrompt) body.system = req.systemPrompt;

        const res = await guardedFetch(creds, joinUrl(creds.baseUrl || DEFAULT_BASE, '/v1/messages'), {
            signal: req.signal,
            redirect: 'manual',
            method: 'POST',
            headers: headers(creds),
            body: JSON.stringify(body),
        });

        const redirected = redirectError(res, 'Claude');
        if (redirected) {
            await callbacks.onError(new Error(redirected));
            return;
        }
        if (!res.ok) {
            await callbacks.onError(new Error(await apiError('Claude', res)));
            return;
        }

        let inputTokens = 0;
        let outputTokens = 0;
        try {
            for await (const parsed of sseJson(res)) {
                if (parsed.type === 'content_block_delta' && parsed.delta?.text) {
                    callbacks.onToken(parsed.delta.text);
                } else if (parsed.type === 'message_start' && parsed.message?.usage) {
                    inputTokens = parsed.message.usage.input_tokens || 0;
                } else if (parsed.type === 'message_delta' && parsed.usage) {
                    outputTokens = parsed.usage.output_tokens || 0;
                }
            }
            await callbacks.onDone({ inputTokens, outputTokens });
        } catch (err) {
            await callbacks.onError(err instanceof Error ? err : new Error(String(err)));
        }
    },

    async testConnection(creds: ProviderCredentials, model: string) {
        return testConnectionWithTimeout(async signal => {
            const res = await guardedFetch(creds, joinUrl(creds.baseUrl || DEFAULT_BASE, '/v1/messages'), {
                signal,
                redirect: 'manual',
                method: 'POST',
                headers: headers(creds),
                body: JSON.stringify({ model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }),
            });
            refuseRedirect(res, 'Claude');
            if (!res.ok) {
                return { ok: false, error: await apiError('Claude', res) };
            }
            return { ok: true };
        });
    },
};
