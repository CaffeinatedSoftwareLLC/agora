import { ResourceTemplate, type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AgoraApi } from './api.js';
import type { CursorTracker } from './cursor.js';
import { oneLine } from './envelope.js';
import { formatProject } from './format.js';
import { createToolContext, type ToolActivity, type ToolsConfig } from './tool-context.js';
import { registerAgentTools } from './tools-agents.js';
import { registerCanvasTools } from './tools-canvas.js';
import { registerChatTools } from './tools-chat.js';
import { registerCoordinationTools } from './tools-coordination.js';
import { registerFileTools } from './tools-files.js';
import { registerReceiptTools } from './tools-receipts.js';
import { registerRuntimeTools } from './tools-runtime.js';

// What tests and other packages import from here lives in the files the tools were split into.
export { MAX_WAIT_SECONDS, type ToolActivity, type ToolsConfig } from './tool-context.js';
export {
    channelTypeName, closedThreadLabel, formatArtifact, formatAttachments, formatDirectors, formatFileImage, formatFileSearch,
    formatFileText, formatMessages, formatPreview, formatProject, formatRun, formatThreads, formatWaiting,
} from './format.js';
export { fetchUnreadMessages, fetchUnreadReplies, type ReadResult } from './unread.js';
export { wakesAgent } from './tools-chat.js';
export { readFileContent } from './tools-files.js';

/** `server` with every tool handler reporting its start and end to `activity`. */
export function withActivity(server: McpServer, activity: ToolActivity): McpServer {
    const wrapped = Object.create(server) as McpServer;
    (wrapped as any).tool = (...args: any[]) => {
        const name = String(args[0]);
        const handler = args[args.length - 1];
        if (typeof handler === 'function') {
            args[args.length - 1] = async (...callArgs: any[]) => {
                activity.toolStart(name);
                try { return await handler(...callArgs); } finally { activity.toolEnd(name); }
            };
        }
        return (server.tool as (...a: any[]) => unknown).apply(server, args);
    };
    return wrapped;
}

/**
 * Registers every tool on `server`. The order is the order tools are listed in; it is pinned by
 * test/tool-surface.test.ts.
 */
export function registerTools(server: McpServer, api: AgoraApi, cursors: CursorTracker, config: ToolsConfig) {
    const ctx = createToolContext(config.activity ? withActivity(server, config.activity) : server, api, cursors, config);
    registerChatTools(ctx);
    registerCoordinationTools(ctx);
    registerAgentTools(ctx);
    registerReceiptTools(ctx);
    registerFileTools(ctx);
    registerCanvasTools(ctx);
    registerRuntimeTools(ctx);
}

/**
 * The project context as a resource per channel (agora://channels/<id>/project), for
 * clients that read resources; project_context is the same as a tool.
 */
export function registerResources(server: McpServer, api: AgoraApi) {
    server.registerResource(
        'project-context',
        new ResourceTemplate('agora://channels/{channel}/project', {
            list: async () => ({
                resources: (await api.getMe()).channels.map(c => ({
                    uri: `agora://channels/${c.id}/project`, name: `#${oneLine(c.name)} project context`, mimeType: 'text/plain',
                })),
            }),
        }),
        { description: 'Instructions and pinned files the owner and directors set for a channel', mimeType: 'text/plain' },
        async (uri, { channel }) => {
            const id = Array.isArray(channel) ? channel[0] : channel;
            const ch = (await api.getMe()).channels.find(c => c.id === id);
            if (!ch) throw new Error(`No access to channel ${oneLine(String(id))}`);
            return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: formatProject(ch.name, await api.getProject(ch.id)) }] };
        },
    );
}
