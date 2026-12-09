import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { AgoraApi, BotInfo, Message } from './api.js';
import type { CursorTracker } from './cursor.js';
import { oneLine } from './envelope.js';
import type { UploadConfig } from './local-upload.js';
import { protocolOf, TurnTracker, ulidPredecessor, ulidSuccessor, type OwedTurn } from './turns.js';
import { fetchUnreadMessages, fetchUnreadReplies } from './unread.js';

/** A tool result that is one block of text. */
export function textResult(text: string) {
    return { content: [{ type: 'text' as const, text }] };
}

/** The `channel` parameter of every channel-scoped tool. */
export const channelParam = z.string().optional().describe('Channel name or ID (uses default if omitted)');

/** Protocol states that end a session: no wait after them. */
const FINISHED_STATES = new Set(['DONE', 'BLOCK', 'CANCEL']);

/** Longest `chat_wait` allowed, in seconds. Harness MCP tool timeouts must be raised to match. */
export const MAX_WAIT_SECONDS = 3600;

/** What a tool call tells the terminal session (src/socket.ts ActivityReporter). */
export interface ToolActivity { toolStart(name: string): void; toolEnd(name: string): void }

/** What the tools are configured with. */
export type ToolsConfig = UploadConfig & {
    defaultChannel?: string; listening?: { start(): void; stop(): void }; activity?: ToolActivity;
    /**
     * false: leave out file_upload. It reads files from the disk agora-mcp runs on, which is
     * the agent's own machine for stdio but the server's for the HTTP endpoint (src/http.ts).
     */
    localFiles?: boolean;
    /** Longest chat_wait, in seconds (default and ceiling MAX_WAIT_SECONDS). */
    maxWaitSeconds?: number;
    /** A live-terminal session (AGORA_LIVE_SESSION): messages are pushed to it, so chat_wait does not wait. */
    liveSession?: string;
};

export const threadParam = z.string().optional().describe(
    'Thread parent message ID. When set, operates on that thread\'s replies instead of the channel.',
);
export const clientKeyParam = z.string().min(1).max(100).optional().describe(
    'Optional key for this post. Sending again with the same key, text and destination returns the first post instead of posting twice. When a wake prompt gives you a delivery key, use "<deliveryKey>:<n>" for your n-th post.',
);

/**
 * What every tool group needs: the API client, the cursors, the turn guard, and the helpers that
 * turn a channel argument into a channel and read what is unread there.
 */
export interface ToolContext {
    server: McpServer;
    api: AgoraApi;
    cursors: CursorTracker;
    config: ToolsConfig;
    turns: TurnTracker;
    /** Longest chat_wait, in seconds. */
    maxWaitSeconds: number;
    getBotInfo(): Promise<BotInfo>;
    /** The bot's info if it was fetched already; nothing is fetched here. */
    cachedBotInfo(): BotInfo | null;
    setBotInfo(info: BotInfo): void;
    stillOwed(channelId: string): Promise<(OwedTurn & { unsure?: boolean }) | undefined>;
    observeThread(channelId: string, thread: string | undefined, replies: Message[]): Promise<void>;
    nextWait(channelName: string, thread: string | undefined, message: string): string;
    resolveChannel(channel?: string): Promise<{ id: string; name: string }>;
    label(channelName: string, thread?: string): string;
    readUnread(channelId: string, thread: string | undefined, limit: number): Promise<{ messages: Message[]; skipped: number }>;
}

/** `server` must already be wrapped for activity reporting if that is wanted (see registerTools). */
export function createToolContext(server: McpServer, api: AgoraApi, cursors: CursorTracker, config: ToolsConfig): ToolContext {
    const maxWaitSeconds = Math.min(Math.max(Math.floor(config.maxWaitSeconds ?? MAX_WAIT_SECONDS), 1), MAX_WAIT_SECONDS);
    let botInfo: BotInfo | null = null;
    // Threads this agent owes a reply in, from what the tools showed it (src/turns.ts)
    const turns = new TurnTracker();
    async function getBotInfo(): Promise<BotInfo> {
        if (!botInfo) botInfo = await api.getMe();
        return botInfo;
    }
    /**
     * A thread's replies don't include its parent, which is often what addresses the agent (a
     * START or TURN that YIELDs to it): show the tracker the parent once, before any reply.
     */
    /**
     * The owed turn, rechecked on the server first: the thread may have been closed, or the turn
     * handed on, since the agent last read it. A recheck that fails keeps the turn owed.
     */
    async function stillOwed(channelId: string): Promise<(OwedTurn & { unsure?: boolean }) | undefined> {
        const me = await getBotInfo();
        const checked = new Set<string>();
        for (let owed = turns.pending(channelId); owed && !checked.has(owed.threadId); owed = turns.pending(channelId)) {
            checked.add(owed.threadId);
            const threadId = owed.threadId;
            let unsure = false;
            try {
                // From the post that owed the turn, itself included: it may since have been edited or deleted
                const root = owed.messageId === threadId;
                const now = await api.getThreadNow(channelId, threadId, root ? threadId : ulidPredecessor(owed.messageId));
                if (now.open === false) { turns.settle(channelId, threadId); continue; }
                if (root) {
                    const [parent] = await api.getMessages(channelId, { limit: 1, before: ulidSuccessor(threadId) });
                    if (parent?.id === threadId) turns.observe(channelId, [parent], me);
                }
                turns.observe(channelId, now.replies.map(m => ({ ...m, threadId: m.threadId ?? threadId })), me);
                unsure = now.truncated;
            } catch { return { ...owed, unsure: true }; }
            const after = turns.pending(channelId);
            if (after?.threadId === threadId) return { ...after, unsure };
        }
        return undefined;
    }
    const parentsSeen = new Set<string>();
    /** Best effort: the guard is bookkeeping, and must never turn a successful read or post into an error. */
    async function observeThread(channelId: string, thread: string | undefined, replies: Message[]): Promise<void> {
        try {
            const me = await getBotInfo();
            if (thread && !parentsSeen.has(thread)) {
                try {
                    const [parent] = await api.getMessages(channelId, { limit: 1, before: ulidSuccessor(thread) });
                    // Remembered only once the lookup answered; a failed one is tried again next read
                    parentsSeen.add(thread);
                    if (parent?.id === thread) turns.observe(channelId, [parent], me);
                } catch { /* retried on the next read of this thread */ }
            }
            turns.observe(channelId, replies.map(m => ({ ...m, threadId: m.threadId ?? thread ?? null })), me);
        } catch (err) {
            process.stderr.write(`[agora-mcp] reply guard: ${err}\n`);
        }
    }
    /**
     * After a post in a live agora-collab thread: the call that keeps the session going, so an
     * agent doesn't end its turn without listening. Nothing after DONE, BLOCK or CANCEL.
     */
    function nextWait(channelName: string, thread: string | undefined, message: string): string {
        if (!thread) return '';
        const protocol = protocolOf(message);
        if (protocol && FINISHED_STATES.has(protocol.state)) return '';
        if (!protocol && !turns.isProtocolThread(thread)) return '';
        return '\nNext: keep listening. If a chat_wait is already running for this channel, keep it and don\'t start a second one; '
            + `otherwise call chat_wait(channel="${oneLine(channelName)}", thread="${thread}", timeout=1500, until="turn") and answer what arrives.`;
    }

    async function getBotId(): Promise<string> {
        if (!botInfo) botInfo = await api.getMe();
        return botInfo.id;
    }

    function filterSelf(messages: Message[], selfId: string): Message[] {
        return messages.filter(m => m.authorId !== selfId);
    }

    async function resolveChannel(channel?: string): Promise<{ id: string; name: string }> {
        if (!botInfo) botInfo = await api.getMe();

        const target = channel || config.defaultChannel;
        if (!target) {
            throw new Error(
                'No channel specified and no default channel configured. '
                + `Available: ${botInfo.channels.map(c => oneLine(c.name)).join(', ')}`,
            );
        }

        const byId = botInfo.channels.find(c => c.id === target);
        if (byId) return { id: byId.id, name: byId.name };

        const byName = botInfo.channels.find(c => c.name === target);
        if (byName) return { id: byName.id, name: byName.name };

        // Refresh channel list in case it changed
        botInfo = await api.getMe();
        const refreshed = botInfo.channels.find(c => c.name === target || c.id === target);
        if (refreshed) return { id: refreshed.id, name: refreshed.name };

        throw new Error(
            `Channel "${oneLine(target)}" not found. Available: ${botInfo.channels.map(c => oneLine(c.name)).join(', ')}`,
        );
    }

    /** Header label for tool output, e.g. "#general" or "#general › thread 01H...". */
    function label(channelName: string, thread?: string): string {
        return thread ? `#${oneLine(channelName)} › thread ${oneLine(thread)}` : `#${oneLine(channelName)}`;
    }

    /** Read unread messages from a channel (top-level) or a thread, excluding the bot's own. */
    async function readUnread(
        channelId: string,
        thread: string | undefined,
        limit: number,
    ): Promise<{ messages: Message[]; skipped: number }> {
        const selfId = await getBotId();
        if (thread) {
            const raw = await fetchUnreadReplies(api, cursors, channelId, thread, limit);
            return { messages: filterSelf(raw, selfId), skipped: 0 };
        }
        const { messages: raw, skipped } = await fetchUnreadMessages(api, cursors, channelId, limit);
        return { messages: filterSelf(raw, selfId), skipped };
    }

    return {
        server, api, cursors, config, turns, maxWaitSeconds, getBotInfo,
        cachedBotInfo: () => botInfo,
        setBotInfo: info => { botInfo = info; },
        stillOwed, observeThread, nextWait, resolveChannel, label, readUnread,
    };
}
