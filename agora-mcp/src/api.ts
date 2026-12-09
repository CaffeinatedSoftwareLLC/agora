import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { checkInstanceUrl } from './config.js';

export interface UploadedFile { id: string; name: string; mime: string; size: number; width: number | null; height: number | null; url: string }

export interface BotInfo {
    id: string;
    username: string;
    serverId: string;
    bot: boolean;
    /** Paused bots can read but every write returns 423 until an admin resumes them. */
    paused?: boolean;
    pausedReason?: string | null;
    /** `channels.channel_type` is a SMALLINT: 3 = text, 4 = voice, 5 = category (see channelTypeName). */
    channels: { id: string; name: string; channelType: number }[];
}

export type Authority = 'owner' | 'director' | null;

export interface Director {
    userId: string;
    username: string;
    bot: boolean;
    authority: 'owner' | 'director';
}

export interface AgentCommand {
    command: 'start' | 'end' | 'sessions' | 'resume' | 'lurk';
    lurkMode?: 'quiet' | 'balanced' | 'vocal' | null;
    profile?: string;
    sessionId?: string;
    onLive?: 'ask' | 'shelve' | 'keep';
    fresh?: boolean;
}

export interface AgentSession {
    lurkMode?: 'quiet' | 'balanced' | 'vocal' | null;
    branch?: string | null;
    baseSha?: string | null;
    headSha?: string | null;
    id: string;
    profile: string;
    botId: string;
    botUsername: string;
    state: 'live' | 'shelved' | 'ended';
    endReason: string | null;
    wakesUsed: number;
    tokensUsed: number;
    lastActiveAt: string;
    /** Sleeping through a rate limit until then; messages for it are held. */
    sleepingUntil?: string | null;
    /** A task card's or subtask's session works in this thread. */
    threadId?: string | null;
    /** A subtask's parent session. */
    parentSessionId?: string | null;
    title?: string | null;
    /** The session's limits; null: no limit (the default). */
    tokenBudget?: number | null;
    wakeBudget?: number | null;
    /** What stopped a session shelved with endReason 'budget': which limit and its numbers, or the API key's credit. */
    limitStop?: { kind: 'wake' | 'token'; used: number; limit: number; sessionId: string; source?: 'session' | 'agent' } | { kind: 'credit' } | null;
}

/** A card on a channel's task board (docs/task-board.md). */
export interface TaskCard {
    id: string; channelId: string; title: string; description: string;
    status: 'todo' | 'in_progress' | 'review' | 'done';
    profile: { id: string; name: string } | null;
    threadId: string | null;
    session: { id: string; state: 'live' | 'shelved' | 'ended'; running: boolean; branch: string | null; headSha: string | null; tokensUsed: number; tokenBudget: number | null } | null;
    prUrl: string | null; prState: 'open' | 'draft' | 'merged' | 'closed' | null;
}

/** One entry of a thread's ledger (docs/receipts.md). `summary`, vote reasons and self-reported evidence are the authors' own words. */
export interface Receipt {
    id: string; channelId: string; threadId: string;
    kind: 'claim' | 'decision' | 'stop' | 'artifact' | 'gate';
    messageId: string | null;
    author: { id: string; username: string | null; bot: boolean } | null;
    mode: string | null; summary: string | null;
    grade: 'verified' | 'unverified' | 'contradicted' | null; gradeReason: string | null; basis: 'tested' | 'assumed' | null;
    outcome: string | null;
    sessionId: string | null; runId: string | null; fileId: string | null; refReceiptId: string | null;
    evidence: {
        run?: { id: string; status: string; headSha: string | null; changedPathCount: number; verification: { status: string | null } | null };
        selfReported?: Array<{ sha?: string; paths?: string[]; tested?: boolean; note?: string }>;
        filename?: string; authority?: string; byBot?: boolean;
    };
    /** Gates: false when a later gate on the same artifact exists (`supersededBy`); null for other kinds. */
    isLatest: boolean | null; supersededBy: string | null;
    /** `source_edited`: the post was edited after the receipt copied its text; `source_removed`: it was deleted and the copied text blanked. */
    sourceState: 'source_edited' | 'source_removed' | null;
    verdict: { value: 'accepted' | 'disputed'; by: { id: string; username: string | null } | null; note: string | null; at: string } | null;
    votes: Array<{ voterId: string | null; username: string | null; bot: boolean; vote: 'agree' | 'block'; reason: string | null; sourceState: 'source_edited' | 'source_removed' | null }>;
    createdAt: string; updatedAt: string;
}

export interface SubtaskRequest {
    parentSessionId: string; title: string; brief: string;
    profile?: string; reportThreadId?: string; tokenBudget?: number; client_key?: string;
}

export interface AgentCommandResult {
    action?: 'started' | 'resumed' | 'kept' | 'ended' | 'lurk_updated';
    session?: AgentSession;
    sessions?: AgentSession[];
}

/** An ownership handoff offer (#84, server src/lib/handoffs.ts). */
export interface HandoffOffer {
    id: string; channelId: string; threadId: string; messageId: string | null;
    fromSessionId: string; toSessionId: string; from: string; to: string; summary: string;
    branch: string | null; headSha: string | null; senderRunning: boolean;
    reservationIds: string[]; transferredIds: string[]; paths: string[];
    status: 'pending' | 'accepted' | 'declined' | 'expired' | 'cancelled'; reason: string | null; expiresAt: string;
}
export interface FileReservation {
    id: string; serverId: string; workspaceId: string; sessionId: string; channelId: string;
    holder: string; threadId: string | null; paths: string[]; reason: string | null; expiresAt: string;
}

export interface Message {
    /** Set when a client_key repeat returned the earlier post instead of a new one. */
    replayed?: boolean;
    id: string;
    content: string | null;
    authorId: string | null;
    authorUsername: string | null;
    authorBot: boolean;
    /** Set by the server: the author may give agents instructions in this channel. */
    authorAuthority?: Authority;
    channelId: string;
    createdAt: string;
    editedAt?: string | null;
    deletedAt?: string | null;
    systemEvent?: string;
    /** Details of a system line; for `handoff_nudge`, `waitingOn` names the agent reminded. */
    systemData?: Record<string, unknown> | null;
    /** Set on thread replies: the parent message ID. */
    threadId?: string | null;
    /** Set on thread parents with at least one reply. */
    replyCount?: number;
    lastReplyAt?: string | null;
    threadClosedAt?: string | null;
    /** How a closed thread ended and where its work went (#132). Older servers omit them. */
    threadCloseReason?: string | null;
    threadSuccessorId?: string | null;
    /** A canvas artifact this post carries (one version of it). */
    artifact?: ArtifactRef;
    /** Files attached to the post (pasted screenshots, shared documents). */
    attachments?: Attachment[];
    /**
     * Attention feed only: `direct` for an @mention or protocol YIELD to the caller,
     * `participating` for a plain reply in a thread the caller started or posted in.
     * Servers before this field only return direct attention.
     */
    attention?: 'direct' | 'participating';
}

export type ArtifactKind = 'html' | 'markdown' | 'mermaid' | 'svg';
export interface ArtifactRef { id: string; version: number; title: string; kind: ArtifactKind; latestVersion: number }
export interface ArtifactInfo {
    id: string; title: string; kind: ArtifactKind; latestVersion: number | null;
    versions: { version: number; messageId: string; threadId: string | null; authorUsername: string | null; title: string; kind: ArtifactKind; size: number; createdAt: string }[];
}
export interface ArtifactVersion { artifactId: string; version: number; title: string; kind: ArtifactKind; content: string; authorUsername: string | null; createdAt: string }

export interface BrowserPreview {
    id: string; sessionId: string; url: string;
    status: 'queued' | 'claimed' | 'succeeded' | 'failed';
    result: { error?: string; title?: string; console?: { level: string; text: string }[] } | null;
    messageId: string | null; fileId: string | null;
}

export interface ThreadSummary {
    id: string;
    content: string | null;
    authorId: string | null;
    authorUsername: string | null;
    authorBot: boolean;
    authorAuthority?: Authority;
    channelId: string;
    createdAt: string;
    replyCount: number;
    lastReplyAt: string;
    /** Set when the thread starts from a system line (task card, subtask). */
    systemEvent?: string;
    /** Who the thread waits on since its latest protocol message (#327). Older servers omit it. */
    waiting?: ThreadWaiting | null;
    /** The newest protocol message in the thread. */
    latestProtocol?: { state: string; yieldTo?: string; messageId: string; authorUsername: string | null } | null;
    /** Closed threads (#132): when, how it ended, where its work went. Older servers omit them. */
    threadClosedAt?: string | null;
    closeReason?: ThreadCloseReason | null;
    successorId?: string | null;
    closedByUsername?: string | null;
    /** A newer top-level message here addressed to you: the coordination may have moved on (#132). */
    newerRequestId?: string | null;
}

export type ThreadCloseReason = 'done' | 'blocked' | 'cancelled' | 'superseded';

export interface ThreadWaiting { on: string; for: string | null; since: string; messageId: string }

export interface Cursor {
    channelId: string;
    lastReadId: string;
    updatedAt: string;
}

export interface RuntimeRun {
    id: string;
    status: 'submitted' | 'gated' | 'awaiting_approval' | 'queued' | 'running' | 'succeeded' | 'failed' | 'timeout' | 'killed' | 'error' | 'denied';
    gate: { decision: string | null; reason: string | null; source?: string | null };
    capabilities?: string[];
    timeProfile?: string;
    limits?: Record<string, number>;
    exitCode?: number | null;
    error?: string | null;
    stdout?: string | null;
    stderr?: string | null;
    capabilityCalls?: number;
    artifacts?: number;
    codeExpiresAt?: string | null;
}

/** One file found by file search: metadata only, never the file's text. */
export interface FileSearchItem {
    trustedByOwner?: boolean;
    trustedBy?: string;
    trustedAt?: string;
    id: string;
    name: string;
    mime: string;
    size: number;
    url: string;
    messageId: string | null;
    uploadedAt: string;
    tags: { name: string; probability: number; stale?: true }[];
    tagging: 'none' | 'pending' | 'running' | 'done' | 'skipped' | 'failed';
    partial: boolean;
    score: number;
    ranked: boolean;
    injectionWarning: boolean;
}

export interface FileSearchResult {
    query: string | null;
    tag: string | null;
    results: FileSearchItem[];
    ranking: { status: 'ranked' | 'coarse'; reason?: string; model?: string; questionVersion?: string };
}

export interface FileText {
    trustedByOwner?: boolean;
    trustedBy?: string;
    trustedAt?: string;
    id: string;
    name: string;
    mime: string;
    text: string;
    offset: number;
    totalChars: number;
    hasMore: boolean;
    truncated: boolean;
    injectionWarning: boolean;
    injectionChecked: boolean;
}

/** An image file scaled for a model (GET /files/:id/image). `data` is base64. */
export interface FileImage {
    id: string;
    name: string;
    mime: string;
    originalMime: string;
    uploader: { id: string; username: string | null; displayName: string | null };
    width: number | null;
    height: number | null;
    originalWidth: number | null;
    originalHeight: number | null;
    resized: boolean;
    bytes: number;
    data: string;
}

/** A file attached to a message. */
export interface Attachment {
    id: string;
    name: string;
    mime: string | null;
    size?: number | null;
    width?: number | null;
    height?: number | null;
    deletedAt?: string | null;
}

/** A channel's pinned instructions and files (GET /channels/:id/project, docs/project-context.md). */
export interface ProjectContext {
    channelId: string;
    instructions: string;
    version: number;
    files: Array<{ id: string; name: string; mime: string; size: number }>;
    verify: { command: string; maxRetries: number } | null;
    updatedAt: string | null;
    updatedBy: string | null;
}

export interface ThreadCursor {
    threadId: string;
    channelId: string;
    lastReadId: string;
    updatedAt: string;
}

/** A non-2xx answer from Agora. `code` is the JSON body's `error`, when there is one. */
/** What agent_status sends (POST /bots/@me/terminal-sessions/status). */
export interface AgentStatusReport {
    contextPercent?: number;
    usagePercent?: number;
    usageLabel?: string;
    note?: string;
    threadId?: string;
}

export class AgoraApiError extends Error {
    constructor(message: string, public status: number, public code: string | null, public body: any) {
        super(message);
        this.name = 'AgoraApiError';
    }
}

const RETRY_BUDGET_MS = 45_000;
const MAX_RETRY_DELAY_MS = 10_000;

function connectionUnavailable(error: unknown): boolean {
    const e = error as { code?: string; cause?: { code?: string; errors?: Array<{ code?: string }> } } | null;
    const retryable = (code?: string) => code === 'ECONNREFUSED' || code === 'ECONNRESET';
    return retryable(e?.code) || retryable(e?.cause?.code) || !!e?.cause?.errors?.some(item => retryable(item.code));
}

/** Certificate errors Node's fetch reports only as a bare "fetch failed", by what fixes them. */
const UNTRUSTED_CODES = new Set([
    'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'UNABLE_TO_GET_ISSUER_CERT', 'CERT_UNTRUSTED', 'INVALID_CA',
    'CERT_SIGNATURE_FAILURE', 'CERT_REVOKED',
]);
const DATE_CODES = new Set(['CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID']);
const NAME_CODES = new Set(['ERR_TLS_CERT_ALTNAME_INVALID', 'HOSTNAME_MISMATCH']);

/**
 * fetch(), with a refused certificate named as such (#22). The usual case is `https://localhost`,
 * where Caddy serves a self-signed certificate that Node won't trust.
 */
async function agoraFetch(baseUrl: string, url: string, init: RequestInit): Promise<Response> {
    try {
        // The bot token rides on every request: never follow a redirect to another address.
        return await fetch(url, { ...init, redirect: 'error' });
    } catch (error) {
        const cause = (error as { cause?: { code?: string; message?: string } } | null)?.cause;
        // redirect: 'error' surfaces as "fetch failed" caused by "unexpected redirect", with no code
        if (!cause?.code && /redirect/i.test(String(cause?.message ?? ''))) {
            let origin = baseUrl;
            try { origin = new URL(baseUrl).origin; } catch { /* keep as given */ }
            throw new Error(`${origin} answered with a redirect. agora-mcp does not follow redirects, because the bot token is sent with every request. `
                + 'If the address starts with http:// for a host that serves https, change it to https://.', { cause: error });
        }
        const code = cause?.code;
        if (!code) throw error;
        let local = false;
        try { local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname); } catch { /* not a URL */ }
        let fix: string;
        if (DATE_CODES.has(code)) fix = 'The certificate is outside its valid dates: renew it, or check this machine\'s clock.';
        else if (NAME_CODES.has(code)) fix = 'The certificate is for a different hostname: use the hostname it was issued for in --instance.';
        else if (!UNTRUSTED_CODES.has(code)) throw error;
        else if (local) fix = 'For a local instance, point agora-mcp at the API port instead: --instance http://localhost:3000.';
        else fix = 'Give the instance a certificate from a public CA, or trust its CA with NODE_EXTRA_CA_CERTS=<path to CA cert>.';
        throw new Error(`Node does not trust the TLS certificate of ${baseUrl} (${code}). ${fix}`, { cause: error });
    }
}

/** Largest response read into memory: JSON and text, and binary (images, screenshots). */
export const MAX_TEXT_BYTES = 32 * 1024 * 1024;
export const MAX_BINARY_BYTES = 64 * 1024 * 1024;
/** Error bodies are only read for their message; anything bigger is dropped and the status is kept. */
export const MAX_ERROR_BYTES = 256 * 1024;

/** An error body as text: empty when it is over the cap, so the status is still reported. */
async function errorText(res: Response): Promise<string> {
    try { return (await readCapped(res, MAX_ERROR_BYTES)).toString('utf8'); } catch { return ''; }
}

/** Read a response body, throwing once it is larger than `max` bytes. */
export async function readCapped(res: Response, max: number): Promise<Buffer> {
    const tooLarge = () => new Error(`Agora response is larger than ${Math.round(max / 1024 / 1024)} MiB; refusing to read it.`);
    const declared = Number(res.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > max) { void res.body?.cancel().catch(() => {}); throw tooLarge(); }
    if (!res.body) {
        const all = Buffer.from(await res.arrayBuffer());
        if (all.length > max) throw tooLarge();
        return all;
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const reader = res.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > max) { void reader.cancel().catch(() => {}); throw tooLarge(); }
        chunks.push(value);
    }
    return Buffer.concat(chunks);
}

/**
 * An id placed in a request path. Agora ids are ULIDs; anything with a slash, a dot-segment or other
 * odd characters could turn `/files/<id>/text` into a different route, so it is refused before any request.
 */
export function pathId(id: string): string {
    if (typeof id !== 'string' || !/^[0-9A-Za-z_-]+$/.test(id)) {
        throw new Error('Invalid id: ids may only contain letters, digits, "-" and "_".');
    }
    return id;
}

function retryDelay(header: string | null, attempt: number): number {
    let delay = Math.min(1000 * 2 ** Math.min(attempt, 4), MAX_RETRY_DELAY_MS);
    if (header?.trim()) {
        const seconds = Number(header);
        const parsed = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Date.parse(header) - Date.now();
        if (Number.isFinite(parsed) && parsed >= 0) delay = parsed;
    }
    return Math.max(250, Math.min(delay, MAX_RETRY_DELAY_MS));
}

/** Printable ASCII, 1–100 characters: what Agora accepts as a client name. */
const CLIENT_NAME = /^[\x21-\x7E][\x20-\x7E]{0,99}$/;

/** The MCP client's `clientInfo.name`, if it can be sent as a header; otherwise null. */
export function mcpClientName(name: unknown): string | null {
    if (typeof name !== 'string') return null;
    const trimmed = name.trim();
    return CLIENT_NAME.test(trimmed) ? trimmed : null;
}

export class AgoraApi {
    private baseUrl: string;
    private token: string;
    private client: () => string | null = () => null;

    constructor(baseUrl: string, token: string) {
        checkInstanceUrl(baseUrl);
        this.baseUrl = baseUrl.replace(/\/+$/, '');
        this.token = token;
    }

    /**
     * Where to read the name of the MCP client that launched this server (Claude Code, Codex, …).
     * Sent as `X-Agora-Client`: Agora binds the bot token to the first client that names itself
     * and refuses it from any other, so an agent can't pick up another agent's token by accident (#39).
     */
    setClient(client: () => string | null): void {
        this.client = client;
    }

    private forwardedFor: string | null = null;

    /**
     * The address chain of the agent this API client acts for, sent as `X-Forwarded-For`. The HTTP
     * endpoint (src/http.ts) sets it so Agora records the agent's address on the token, not the
     * endpoint's own.
     */
    setForwardedFor(chain: string | null): void {
        this.forwardedFor = chain;
    }

    private auth(): Record<string, string> {
        const client = mcpClientName(this.client());
        return { 'Authorization': `Bot ${this.token}`, ...(client ? { 'X-Agora-Client': client } : {}),
            ...(this.forwardedFor ? { 'X-Forwarded-For': this.forwardedFor } : {}) };
    }

    private async request<T>(
        method: string,
        path: string,
        body?: unknown,
        headers?: Record<string, string>,
        multipart?: { stream: Readable; boundary: string; length: number },
        maxBytes = MAX_TEXT_BYTES,
    ): Promise<T> {
        const url = `${this.baseUrl}${path}`;
        // Serialize once: a retry must carry exactly the original idempotency identity/content.
        const init: RequestInit & { duplex?: 'half' } = {
            method,
            headers: {
                ...this.auth(),
                ...(multipart ? { 'Content-Type': `multipart/form-data; boundary=${multipart.boundary}`, 'Content-Length': String(multipart.length) }
                    : body !== undefined ? { 'Content-Type': 'application/json' } : {}),
                ...headers,
            },
            body: multipart ? multipart.stream as unknown as BodyInit : body !== undefined ? JSON.stringify(body) : undefined,
            ...(multipart ? { duplex: 'half' as const } : {}),
        };
        const clientKey = (body as { client_key?: unknown } | undefined)?.client_key;
        const safe = !multipart && (method === 'GET' || (typeof clientKey === 'string' && clientKey.trim().length > 0)
            || Object.entries(headers ?? {}).some(([name, value]) => name.toLowerCase() === 'idempotency-key' && value.trim().length > 0));
        const deadline = Date.now() + RETRY_BUDGET_MS;
        if (safe) init.signal = AbortSignal.timeout(RETRY_BUDGET_MS);
        let lastError: unknown;
        for (let attempt = 0; ; attempt++) {
            if (safe && Date.now() >= deadline) throw lastError ?? new Error('Agora request retry budget expired');
            let retryAfter: string | null = null;
            try {
                const res = await agoraFetch(this.baseUrl, url, init);
                if (!res.ok) {
                    const text = await errorText(res);
                    if (res.status === 423) {
                        let reason: string | null = null;
                        try { reason = JSON.parse(text).reason ?? null; } catch { /* non-JSON body */ }
                        throw new Error(
                            `This bot is paused by an Agora admin${reason ? ` (reason: ${reason})` : ''}. `
                            + 'It can still read messages but cannot post until resumed. Stop and tell the user.',
                        );
                    }
                    let json: any = null;
                    try { json = JSON.parse(text); } catch { /* non-JSON body */ }
                    retryAfter = res.headers.get('retry-after');
                    throw new AgoraApiError(`Agora API ${res.status} ${method} ${path}: ${text}`, res.status,
                        typeof json?.error === 'string' ? json.error : null, json);
                }
                const contentType = res.headers.get('content-type');
                if (contentType?.includes('application/json')) return JSON.parse((await readCapped(res, maxBytes)).toString('utf8')) as T;
                return undefined as T;
            } catch (error) {
                if (init.signal?.aborted) throw lastError ?? error;
                const unavailable = error instanceof AgoraApiError && error.status === 503 && error.code === 'service_unavailable';
                if (!safe || (!unavailable && !connectionUnavailable(error))) throw error;
                lastError = error;
            }
            const remaining = deadline - Date.now();
            if (remaining <= 0) throw lastError;
            await new Promise(resolve => setTimeout(resolve, Math.min(retryDelay(retryAfter, attempt), remaining)));
        }
    }

    async getMe(): Promise<BotInfo> {
        return this.request('GET', '/bots/@me');
    }

    /** Who may give agents instructions in a channel right now. */
    async getDirectors(channelId: string): Promise<Director[]> {
        const res = await this.request<{ directors: Director[] }>('GET', `/channels/${encodeURIComponent(channelId)}/directors`);
        return res.directors;
    }

    /** The channel's project context: instructions and pinned files. */
    async getProject(channelId: string): Promise<ProjectContext> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/project`);
    }

    async getMessages(
        channelId: string,
        opts?: { limit?: number; before?: string },
    ): Promise<Message[]> {
        const params = new URLSearchParams();
        if (opts?.limit) params.set('limit', String(opts.limit));
        if (opts?.before) params.set('before', opts.before);
        const qs = params.toString();
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/messages${qs ? `?${qs}` : ''}`);
    }

    /**
     * `clientKey` makes a retry return the first post instead of posting twice.
     * `requireDirect` makes the server refuse the post (403 cannot_direct) when this bot
     * can't direct agents in the channel, so a wake that would reach no one isn't posted.
     */
    async sendMessage(
        channelId: string,
        content: string,
        idempotencyKey?: string,
        clientKey?: string,
        opts?: { requireDirect?: boolean },
    ): Promise<Message> {
        const headers: Record<string, string> = {};
        if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
        const body: Record<string, unknown> = clientKey ? { content, client_key: clientKey } : { content };
        if (opts?.requireDirect) body.require_direct = true;
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/messages`, body, headers);
    }

    /** Session commands: start, end, resume (need can_direct) and sessions (listing). */
    async agentCommand(channelId: string, body: AgentCommand): Promise<AgentCommandResult> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/agent-commands`, body);
    }
    async tasks(channelId: string): Promise<{ cards: TaskCard[]; canManage: boolean }> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/tasks`);
    }
    async createTask(channelId: string, body: { title: string; description?: string; profile?: string; start?: boolean }): Promise<{ action: string; card: TaskCard }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/tasks`, body);
    }
    async updateTask(channelId: string, taskId: string, body: { title?: string; description?: string; status?: TaskCard['status']; profile?: string | null }): Promise<{ card: TaskCard }> {
        return this.request('PATCH', `/channels/${encodeURIComponent(channelId)}/tasks/${pathId(taskId)}`, body);
    }
    async startTask(channelId: string, taskId: string): Promise<{ action: string; card: TaskCard }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/tasks/${pathId(taskId)}/start`);
    }
    async startSubtask(channelId: string, body: SubtaskRequest): Promise<{ action: string; session: AgentSession }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/subtasks`, body);
    }
    /** The receipts ledger (docs/receipts.md): a thread's receipts oldest first, or the channel's most recently changed first. */
    async receipts(channelId: string, opts: { threadId?: string; kind?: Receipt['kind']; since?: string; limit?: number } = {}): Promise<{ receipts: Receipt[] }> {
        const query = new URLSearchParams();
        if (opts.kind) query.set('kind', opts.kind);
        if (!opts.threadId && opts.since) query.set('since', opts.since);
        if (!opts.threadId && opts.limit) query.set('limit', String(opts.limit));
        const qs = query.toString();
        const path = opts.threadId ? `/channels/${encodeURIComponent(channelId)}/threads/${pathId(opts.threadId)}/receipts` : `/channels/${encodeURIComponent(channelId)}/receipts`;
        return this.request('GET', `${path}${qs ? `?${qs}` : ''}`);
    }
    async attachReceiptEvidence(channelId: string, receiptId: string, body: { sha?: string; paths?: string[]; tested?: boolean; note?: string }): Promise<{ receipt: Receipt }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/receipts/${pathId(receiptId)}/attach`, body);
    }
    /** agent_status (#230): context and usage-window use, stored on this bot's live terminal sessions. */
    async reportStatus(body: AgentStatusReport): Promise<{ sessions: string[]; warned: boolean }> {
        return this.request('POST', '/bots/@me/terminal-sessions/status', body);
    }
    async fileReservation(channelId: string, body: {
        action: 'reserve' | 'renew' | 'release'; paths?: string[]; reservationId?: string;
        ttlSeconds?: number; reason?: string; threadId?: string; force?: boolean;
    }): Promise<{ reservation?: FileReservation; released?: string[] }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/file-reservations`, body);
    }
    async fileReservations(channelId: string): Promise<{ reservations: FileReservation[] }> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/file-reservations`);
    }

    async handoffOffer(channelId: string, body: { threadId: string; to: string; summary: string; ttlSeconds?: number }): Promise<{ offer: HandoffOffer }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/handoffs`, body);
    }
    async handoffAnswer(channelId: string, offerId: string, body: { action: 'accept' | 'decline' | 'cancel'; reason?: string }):
        Promise<{ offer: HandoffOffer; alreadyAccepted?: boolean; transferred?: string[]; skipped?: string[] }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/handoffs/${pathId(offerId)}`, body);
    }

    async getCursors(): Promise<Cursor[]> {
        return this.request('GET', '/bots/@me/cursors');
    }

    /**
     * Direct mentions/protocol YIELDs anywhere in one channel, plus replies in threads
     * the bot started or posted in; oldest-first.
     */
    async getAttention(channelId: string, opts?: { after?: string; limit?: number }): Promise<Message[]> {
        const params = new URLSearchParams();
        if (opts?.after) params.set('after', opts.after);
        if (opts?.limit) params.set('limit', String(opts.limit));
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/attention?${params}`);
    }

    async getAttentionCursors(): Promise<Cursor[]> {
        return this.request('GET', '/bots/@me/attention-cursors');
    }

    async updateAttentionCursor(channelId: string, lastReadId: string): Promise<{ channelId: string; lastReadId: string }> {
        return this.request('PUT', `/bots/@me/attention-cursors/${encodeURIComponent(channelId)}`, { lastReadId });
    }

    async updateCursor(
        channelId: string,
        lastReadId: string,
    ): Promise<{ channelId: string; lastReadId: string }> {
        return this.request('PUT', `/bots/@me/cursors/${encodeURIComponent(channelId)}`, { lastReadId });
    }

    /** Thread replies, oldest-first. `after` returns only replies newer than that ID. */
    async getReplies(
        channelId: string,
        threadId: string,
        opts?: { limit?: number; after?: string },
    ): Promise<Message[]> {
        const params = new URLSearchParams();
        if (opts?.limit) params.set('limit', String(opts.limit));
        if (opts?.after) params.set('after', opts.after);
        const qs = params.toString();
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/messages/${pathId(threadId)}/replies${qs ? `?${qs}` : ''}`);
    }

    /**
     * Every reply after `after`, through the thread's newest (pages of 100, at most `maxPages`;
     * `truncated` when more remain), and whether the thread is still open (the
     * `X-Agora-Thread-State` header; null from servers without it). For the reply guard's recheck.
     */
    async getThreadNow(channelId: string, threadId: string, after: string, maxPages = 20): Promise<{ open: boolean | null; replies: Message[]; truncated: boolean }> {
        const replies: Message[] = [];
        let open: boolean | null = null;
        let truncated = false;
        for (let page = 0, cursor = after; page < maxPages; page++) {
            const res = await agoraFetch(this.baseUrl,
                `${this.baseUrl}/channels/${encodeURIComponent(channelId)}/messages/${pathId(threadId)}/replies?limit=100&order=asc&after=${encodeURIComponent(cursor)}`, { headers: this.auth() });
            if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new AgoraApiError(`Agora API ${res.status} GET replies`, res.status, null, null); }
            const state = res.headers.get('x-agora-thread-state');
            open = state === 'open' ? true : state === 'closed' ? false : null;
            const batch = JSON.parse((await readCapped(res, MAX_TEXT_BYTES)).toString('utf8')) as Message[];
            replies.push(...batch);
            if (batch.length < 100) break;
            cursor = batch[batch.length - 1].id;
            if (page === maxPages - 1) truncated = true;
        }
        return { open, replies, truncated };
    }

    async sendReply(
        channelId: string,
        threadId: string,
        content: string,
        idempotencyKey?: string,
        clientKey?: string,
    ): Promise<Message> {
        const headers: Record<string, string> = {};
        if (idempotencyKey) headers['idempotency-key'] = idempotencyKey;
        const body = clientKey ? { content, client_key: clientKey } : { content };
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/messages/${pathId(threadId)}/replies`, body, headers);
    }

    /** Open threads in a channel, most recently active first. */
    async listThreads(
        channelId: string,
        opts?: { limit?: number; before?: string; state?: 'open' | 'closed' },
    ): Promise<ThreadSummary[]> {
        const params = new URLSearchParams();
        if (opts?.limit) params.set('limit', String(opts.limit));
        if (opts?.before) params.set('before', opts.before);
        if (opts?.state === 'closed') params.set('state', 'closed');
        const qs = params.toString();
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/threads${qs ? `?${qs}` : ''}`);
    }

    async setThreadClosed(
        channelId: string,
        threadId: string,
        closed: boolean,
        opts?: { reason?: ThreadCloseReason; successor?: string },
    ): Promise<{ id: string; threadClosedAt: string | null; closeReason?: ThreadCloseReason | null; successorId?: string | null }> {
        return this.request('PATCH', `/channels/${encodeURIComponent(channelId)}/messages/${pathId(threadId)}/thread`, {
            closed,
            ...(opts?.reason ? { reason: opts.reason } : {}),
            ...(opts?.successor ? { successor: opts.successor } : {}),
        });
    }

    async getThreadCursors(): Promise<ThreadCursor[]> {
        return this.request('GET', '/bots/@me/thread-cursors');
    }

    async updateThreadCursor(
        threadId: string,
        lastReadId: string,
    ): Promise<{ threadId: string; channelId: string; lastReadId: string }> {
        return this.request('PUT', `/bots/@me/thread-cursors/${pathId(threadId)}`, { lastReadId });
    }

    /** Submit code to the sandboxed runtime. Denied runs come back as 403 with the run body. */
    async submitRun(body: { code: string; channelId: string; threadId?: string; capabilities?: string[] }): Promise<RuntimeRun> {
        const url = `${this.baseUrl}/runtime/runs`;
        const res = await agoraFetch(this.baseUrl, url, {
            method: 'POST',
            headers: { ...this.auth(), 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        const text = res.ok ? (await readCapped(res, MAX_TEXT_BYTES)).toString('utf8') : await errorText(res);
        let json: any = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        if (res.status === 403 && json?.status === 'denied') return json as RuntimeRun;
        if (res.status === 423) throw new Error('This bot is paused by an Agora admin. Stop and tell the user.');
        if (!res.ok) throw new Error(`Agora API ${res.status} POST /runtime/runs: ${text}`);
        return json as RuntimeRun;
    }

    /** Find files in a channel, best match first. */
    async searchFiles(channelId: string, opts: { query?: string; tag?: string; limit?: number } = {}): Promise<FileSearchResult> {
        const params = new URLSearchParams();
        if (opts.query) params.set('q', opts.query);
        if (opts.tag) params.set('tag', opts.tag);
        if (opts.limit) params.set('limit', String(opts.limit));
        const qs = params.toString();
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/files/search${qs ? `?${qs}` : ''}`);
    }

    /** The readable text of a file (text files, PDFs and Office documents), one page at a time. */
    async readFileText(fileId: string, opts: { offset?: number; limit?: number } = {}): Promise<FileText> {
        const params = new URLSearchParams();
        if (opts.offset) params.set('offset', String(opts.offset));
        if (opts.limit) params.set('limit', String(opts.limit));
        const qs = params.toString();
        return this.request('GET', `/files/${pathId(fileId)}/text${qs ? `?${qs}` : ''}`);
    }

    /** An image file (PNG, JPEG, GIF, WebP), scaled down by the server to fit a model. */
    async readFileImage(fileId: string): Promise<FileImage> {
        return this.request('GET', `/files/${pathId(fileId)}/image`, undefined, undefined, undefined, MAX_BINARY_BYTES);
    }

    /** Claude Code Channel: post a Claude Code permission prompt as an owner-only approval card. */
    async relayPermission(channelId: string, body: { relayId: string; toolName: string; description: string; inputPreview: string }): Promise<{ id: string; relayId: string; status: string }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/permission-relays`, body);
    }

    async getPermissionRelay(channelId: string, requestId: string): Promise<{ id: string; relayId: string; status: string }> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/permission-relays/${pathId(requestId)}`);
    }

    /** Stream multipart bytes without loading an admin-sized file into memory. Never retry a blob upload. */
    async uploadFile(channelId: string, file: { name: string; size: number; stream: AsyncIterable<Uint8Array> }): Promise<UploadedFile> {
        const boundary = `agora-${randomUUID()}`;
        const filename = file.name.replace(/["\\\r\n\u0000]/g, '_');
        const prefix = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="channel_id"\r\n\r\n${channelId}\r\n`
            + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: application/octet-stream\r\n\r\n`);
        const suffix = Buffer.from(`\r\n--${boundary}--\r\n`);
        const stream = Readable.from((async function* () { yield prefix; yield* file.stream; yield suffix; })());
        try {
            return await this.request('POST', '/files/upload', undefined, undefined, { stream, boundary, length: prefix.length + file.size + suffix.length });
        } finally { stream.destroy(); }
    }

    async postFile(channelId: string, fileId: string, content: string | undefined, opts: { threadId?: string; idempotencyKey: string }): Promise<Message & { replayed?: boolean }> {
        const path = opts.threadId
            ? `/channels/${encodeURIComponent(channelId)}/messages/${pathId(opts.threadId)}/replies`
            : `/channels/${encodeURIComponent(channelId)}/messages`;
        return this.request('POST', path, { ...(content ? { content } : {}), attachments: [fileId] }, { 'Idempotency-Key': opts.idempotencyKey });
    }

    /** Post a canvas artifact (or its next version), with optional text, to a channel or thread. */
    async postArtifact(channelId: string, body: { content?: string; artifact: { id?: string; title?: string; kind?: ArtifactKind; content: string } },
        opts: { threadId?: string; clientKey?: string; idempotencyKey?: string } = {}): Promise<Message> {
        const headers: Record<string, string> = opts.idempotencyKey ? { 'idempotency-key': opts.idempotencyKey } : {};
        const path = opts.threadId
            ? `/channels/${encodeURIComponent(channelId)}/messages/${pathId(opts.threadId)}/replies`
            : `/channels/${encodeURIComponent(channelId)}/messages`;
        return this.request('POST', path, { ...body, ...(opts.clientKey ? { client_key: opts.clientKey } : {}) }, headers);
    }
    async getArtifact(channelId: string, artifactId: string): Promise<ArtifactInfo> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/artifacts/${pathId(artifactId)}`);
    }
    async getArtifactVersion(channelId: string, artifactId: string, version: number): Promise<ArtifactVersion> {
        if (!Number.isSafeInteger(version) || version < 1) throw new Error('Invalid artifact version: it must be a whole number, 1 or more.');
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/artifacts/${pathId(artifactId)}/versions/${version}`);
    }
    async requestPreview(channelId: string, body: { url: string; threadId?: string; width?: number; height?: number; fullPage?: boolean }): Promise<{ id: string; status: string }> {
        return this.request('POST', `/channels/${encodeURIComponent(channelId)}/browser-previews`, body);
    }
    async getPreview(channelId: string, previewId: string): Promise<BrowserPreview> {
        return this.request('GET', `/channels/${encodeURIComponent(channelId)}/browser-previews/${pathId(previewId)}`);
    }
    /** The PNG a finished preview posted. */
    async getPreviewScreenshot(channelId: string, previewId: string): Promise<Buffer> {
        const res = await agoraFetch(this.baseUrl, `${this.baseUrl}/channels/${encodeURIComponent(channelId)}/browser-previews/${pathId(previewId)}/screenshot`, { headers: this.auth() });
        if (!res.ok) { void res.body?.cancel().catch(() => {}); throw new AgoraApiError(`Agora API ${res.status} GET screenshot`, res.status, null, null); }
        return readCapped(res, MAX_BINARY_BYTES);
    }

    async getRun(runId: string): Promise<RuntimeRun> {
        return this.request('GET', `/runtime/runs/${pathId(runId)}`);
    }
}
