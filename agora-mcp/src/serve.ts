/** The MCP server itself (src/index.ts dispatches here unless it runs a hook). */

import { readFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadStartupConfig } from './invites.js';
import { startHookState } from './hook-state.js';
import { AgoraApi } from './api.js';
import { ClientSession, configuredClientName, observeTransport } from './client-session.js';
import { CursorTracker } from './cursor.js';
import { registerResources, registerTools } from './tools.js';
import { ActivityReporter, connectSocket, ListeningReporter } from './socket.js';
import { channelServerOptions, parseChannelOptions, startChannel } from './channel-server.js';

// package.json sits one level above dist/ in the installed package.
const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };

const args = process.argv.slice(2);

const options = parseChannelOptions(args, process.env);
const config = await loadStartupConfig(args);

const api = new AgoraApi(config.instance, config.token);
const cursors = new CursorTracker(api);

// Channel mode (docs/claude-channel.md): declare the claude/channel capability so Claude Code
// registers a listener for pushed messages. Claude Code delivers `instructions` to Claude.
const server = options.channelMode
    ? new McpServer({ name: 'agora', version }, channelServerOptions(options))
    : new McpServer({ name: 'agora', version });

const listening = !options.channelMode && options.presence ? new ListeningReporter() : undefined;
// Terminal session (#112): with presence (or as a channel), Agora tracks this agent as a
// terminal session; tool calls report working/idle to it. Hosted runs pass --no-presence.
// Not as a live terminal's Channel (AGORA_LIVE_SESSION): that CLI is a session Agora started and
// reports through its own host, so it is no terminal session and writes no hook state.
const activity = (options.channelMode || options.presence) && !options.liveSession ? new ActivityReporter() : undefined;
registerTools(server, api, cursors, { defaultChannel: config.defaultChannel, uploadRoot: config.uploadRoot,
    allowOutsideWorkdir: config.allowOutsideWorkdir, listening, activity, liveSession: options.liveSession });
registerResources(server, api);

// Every request names the MCP client that launched us: Agora binds the bot token to that client
// and refuses it from others (#39). The name comes from each request's _meta (MCP 2026-07-28),
// else initialize, else --client / AGORA_CLIENT (src/client-session.ts, #299).
const session = new ClientSession({
    initializeName: () => server.server.getClientVersion()?.name,
    configured: configuredClientName(args, process.env),
    onStart: () => {
        openSocket();
        // Tell the Claude Code and Codex hooks (src/hook.ts) where this session's Agora connection
        // is. Not for hosted runs (--no-presence): the hooks are for bring-your-own sessions, and a
        // hosted run's token stays off the disk.
        if (activity) startHookState(config, client);
    },
});
const client = () => session.name();
api.setClient(client);

// Opened once the session has started (initialized, or a stateless client's first request), so
// no pushed message is sent before Claude Code is listening and the socket names the client too.
// The socket reports "connected / listening" to Agora, and in channel mode carries the messages.
function openSocket(): void {
    if (options.channelMode) {
        const socket = connectSocket(config.instance, config.token, 'channel', client);
        startChannel(server.server, socket, api, { ...options, defaultChannel: config.defaultChannel });
        activity?.attach(socket);
    } else if (listening) {
        const socket = connectSocket(config.instance, config.token, 'mcp', client);
        listening.attach(socket);
        activity?.attach(socket);
    }
}
const transport = new StdioServerTransport();
await server.connect(transport);
observeTransport(transport, session);

// The socket's reconnect timers would keep the process alive after Claude Code (or any
// client) goes away; stdin closing means the session is over.
if (options.channelMode || listening) {
    const exit = () => process.exit(0);
    process.stdin.once('end', exit);
    process.stdin.once('close', exit);
}
