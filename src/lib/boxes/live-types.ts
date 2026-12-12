/** Constants and shapes shared by the live-terminal hub and its handshake (live-hub.ts). */

export const LIVE_PROTOCOL = 1;
export const RING_BYTES = 256 * 1024;
export const DEFAULT_COLS = 120;
export const DEFAULT_ROWS = 32;
/** Output the agent's terminal may send, bytes per second, before the host is told to slow down. */
export const LIVE_RATE_BYTES = 2 * 1024 * 1024;
export const MAX_VIEWERS_PER_USER = 5;
export const MAX_VIEWERS_PER_SESSION = 25;
/** The "my terminals" page: one socket shows many screens read-only (attachPreview). */
export const MAX_PREVIEW_SOCKETS_PER_USER = 3;
export const MAX_PREVIEW_SESSIONS = 24;
/** Turn rows kept per session (the oldest go). */
export const MAX_TURNS_PER_SESSION = 500;

export const LIVE_STATES = ['starting', 'idle', 'working', 'waiting', 'restarting', 'stopped'] as const;
export type LiveState = typeof LIVE_STATES[number];
/** Codes only: the owner's page maps them to sentences. Never screen text. */
export const LIVE_NOTES = ['no_signal', 'notification', 'channel_unavailable', 'channel_refused', 'exited', 'box_disconnected', 'wake_limit', 'turn_limit', 'not_supported'] as const;


export interface LiveHostInfo { hostId: string; boxId: string; serverId: string; generation: number }
export interface LiveViewerInfo { sessionId: string; userId: string; username: string; role: 'owner' | 'watcher'; sessionEndsMs: number; jti?: string; tokenVersion?: number }

/** Who a preview socket belongs to. It names no session: the page asks for the ones it shows (`preview:watch`). */
export interface LivePreviewInfo { userId: string; username: string; sessionEndsMs: number; jti?: string; tokenVersion?: number }

/** What a live CLI reported for a turn's token use, beyond the total (null: not reported). The terms of src/lib/model-prices.ts. */
export interface LiveUsageDetail { model: string | null; inputTokens: number | null; outputTokens: number | null; cachedInputTokens: number | null; cacheWriteTokens: number | null; /** What the report is of (opencode: the message's id); a repeat of one is booked once. Null from an older host. */ reportId?: string | null }

export const SESSION_ID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
