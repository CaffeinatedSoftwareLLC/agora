import type { AgoraApi, Message } from './api.js';
import type { CursorTracker } from './cursor.js';

export interface ReadResult {
    messages: Message[];
    /** Number of older unread messages skipped (backlog exceeded scan cap). */
    skipped: number;
}

/**
 * Fetch unread messages since the cursor, returning oldest-first.
 *
 * **No cursor (first read):** Returns the newest `maxMessages` for quick
 * context. Sets cursor to the newest returned message.
 *
 * **With cursor, backlog fits in scan window:** Scans backward to the
 * cursor boundary, returns oldest `maxMessages`. Cursor advances to the
 * last returned message; remaining newer messages stay for the next call.
 *
 * **With cursor, backlog exceeds scan window:** Scans the newest maxScan
 * messages. Returns the oldest `maxMessages` from the scanned window.
 * Cursor advances to the last returned message, skipping the gap between
 * the old cursor and the scan window. `skipped` reports the approximate
 * count so the caller can warn. This ensures forward progress — without
 * it, subsequent calls would return the same batch forever.
 */
export async function fetchUnreadMessages(
    api: AgoraApi,
    cursors: CursorTracker,
    channelId: string,
    maxMessages: number,
    pageSize: number = 100,
    maxScan: number = 2000,
): Promise<ReadResult> {
    await cursors.load();
    const cursor = cursors.getCursor(channelId);

    if (!cursor) {
        // First read: fetch newest maxMessages for immediate context.
        // Page backward until we have enough or run out.
        const collected: Message[] = [];
        let before: string | undefined;

        while (collected.length < maxMessages) {
            const fetchLimit = Math.min(pageSize, maxMessages - collected.length);
            const page = await api.getMessages(channelId, { limit: fetchLimit, before });
            if (page.length === 0) break;
            collected.push(...page);
            if (page.length < fetchLimit) break;
            before = page[page.length - 1].id;
        }

        // Reverse to chronological, take last maxMessages (newest)
        collected.reverse();
        const result = collected.slice(-maxMessages);

        if (result.length > 0) {
            await cursors.ack(channelId, result[result.length - 1].id);
        }
        return { messages: result, skipped: 0 };
    }

    // With cursor: scan backward from newest toward the cursor boundary.
    const collected: Message[] = []; // newest-first as collected
    let before: string | undefined;
    let reachedCursor = false;

    while (collected.length < maxScan) {
        const fetchLimit = Math.min(pageSize, maxScan - collected.length);
        const page = await api.getMessages(channelId, { limit: fetchLimit, before });

        if (page.length === 0) {
            reachedCursor = true;
            break;
        }

        let hitCursor = false;
        for (const msg of page) {
            if (msg.id <= cursor) {
                hitCursor = true;
                break;
            }
            collected.push(msg);
        }

        if (hitCursor) {
            reachedCursor = true;
            break;
        }

        if (page.length < fetchLimit) {
            reachedCursor = true;
            break;
        }

        before = page[page.length - 1].id;
    }

    // Reverse to chronological (oldest first)
    collected.reverse();

    // Take oldest maxMessages to preserve continuity.
    const result = collected.slice(0, maxMessages);

    // Calculate skipped messages when scan was incomplete.
    // The gap is between the old cursor and the oldest scanned message.
    // We can't know the exact count, but collected.length == maxScan
    // when incomplete, so report the minimum known skip.
    let skipped = 0;
    if (!reachedCursor && collected.length > 0) {
        // Scan didn't reach cursor — there are unseen messages in the gap.
        // We still advance cursor to make forward progress; without this,
        // every subsequent call returns the same batch forever.
        skipped = -1; // exact count unknown; set to sentinel
    }

    if (result.length > 0) {
        await cursors.ack(channelId, result[result.length - 1].id);
    }

    return { messages: result, skipped };
}

/**
 * Fetch unread replies in a thread, returning oldest-first.
 *
 * Replies are paged oldest-first via `after`, so unlike channels there is no
 * backward scan: with a cursor, return the next `maxMessages` replies after it.
 *
 * **No cursor (first read):** Pages forward up to `maxScan`. If the whole
 * thread fits, returns the newest `maxMessages` for context; otherwise returns
 * the oldest `maxMessages` and later calls continue from there.
 */
export async function fetchUnreadReplies(
    api: AgoraApi,
    cursors: CursorTracker,
    channelId: string,
    threadId: string,
    maxMessages: number,
    pageSize: number = 100,
    maxScan: number = 2000,
): Promise<Message[]> {
    await cursors.loadThreads();
    const cursor = cursors.getThreadCursor(threadId);
    const limit = cursor ? maxMessages : maxScan;

    const collected: Message[] = [];
    let after = cursor;
    let reachedEnd = false;

    while (collected.length < limit) {
        const fetchLimit = Math.min(pageSize, limit - collected.length);
        const page = await api.getReplies(channelId, threadId, { limit: fetchLimit, after });
        collected.push(...page);
        if (page.length < fetchLimit) {
            reachedEnd = true;
            break;
        }
        after = page[page.length - 1].id;
    }

    const result = !cursor && reachedEnd
        ? collected.slice(-maxMessages)
        : collected.slice(0, maxMessages);

    if (result.length > 0) {
        await cursors.ackThread(threadId, result[result.length - 1].id);
    }
    return result;
}
