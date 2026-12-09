import { z } from 'zod';
import { formatRun } from './format.js';
import { type ToolContext, channelParam, textResult } from './tool-context.js';

/** The sandboxed runtime. */
export function registerRuntimeTools(ctx: ToolContext) {
    const { server, api, resolveChannel } = ctx;

    const TERMINAL = new Set(['succeeded', 'failed', 'timeout', 'killed', 'error', 'denied']);

    server.tool(
        'runtime_exec',
        'Run TypeScript/JavaScript in Agora\'s sandbox (Deno). The code can call Agora capabilities via `import { chat, search, generateImage, tts, generateVideo, postFile, postMessage, testReport } from "agora:std"` (or the global `agora`), but has no other network or filesystem access. `testReport(junitXmlOrVitestJson, { title })` posts a results card (declare `chat` for an AI summary). Declare every capability it uses. Depending on this bot\'s access, a human may need to approve the run in the thread first; this tool waits for that. Results (and any files it posts) land in the thread.',
        {
            code: z.string().describe('Deno TypeScript/JavaScript to run. Use console.log for output; top-level await is supported.'),
            capabilities: z.array(z.enum(['chat', 'search', 'image', 'tts', 'video', 'decide'])).optional()
                .describe('Capabilities the code calls through agora:std (undeclared calls are rejected)'),
            channel: channelParam,
            thread: z.string().optional().describe('Thread parent message ID; approval requests and results are posted there'),
            wait: z.boolean().optional().describe('Wait for the run to finish (default true)'),
            timeout: z.number().optional().describe('Max seconds to wait, including human approval (default 300, max 900)'),
        },
        async ({ code, capabilities, channel, thread, wait, timeout }) => {
            const ch = await resolveChannel(channel);
            let run = await api.submitRun({ code, channelId: ch.id, ...(thread ? { threadId: thread } : {}), capabilities: capabilities ?? [] });

            const deadline = Date.now() + Math.min(timeout ?? 300, 900) * 1000;
            if (wait !== false) {
                while (!TERMINAL.has(run.status) && Date.now() < deadline) {
                    await new Promise(r => setTimeout(r, run.status === 'awaiting_approval' ? 3000 : 1000));
                    run = await api.getRun(run.id);
                }
            }
            return textResult(formatRun(run));
        },
    );

    server.tool(
        'runtime_status',
        'Check a sandbox run started with runtime_exec (status, output, errors).',
        { runId: z.string().describe('Run ID returned by runtime_exec') },
        async ({ runId }) => textResult(formatRun(await api.getRun(runId))),
    );
}
