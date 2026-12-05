import { api, ApiError, inBackground } from '../../lib/api';
import { adapterLive, boxModeLabel } from '../boxes/boxRules';

/**
 * Agent session data and the /channels/:id/agent-commands call, shared by the message-box
 * commands (AgentCommands) and the Console Strip / Session Sheet. Server:
 * src/routes/agent-commands.ts.
 */

export interface AgentRun {
  id: string;
  status: 'claimed' | 'succeeded' | 'failed' | 'expired';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  changedPaths: string[];
}

export interface AgentCommandInfo { name: string; summary: string; ownerOnly: boolean }

export interface AgentSession {
  /**
   * 'terminal' (#112): the user's own CLI connected through agora-mcp with presence. It has
   * no profile, host, runs or budget, and lives while agora-mcp is connected.
   */
  kind?: 'hosted' | 'terminal';
  /** Terminal sessions: tool calls agora-mcp has seen. */
  toolCalls?: number;
  /** Terminal sessions: false when the CLI's token use is unknown (shown as "n/a"). */
  usageKnown?: boolean;
  /** Terminal sessions: Claude Code Channel ('channel') or plain MCP with chat_wait ('mcp'). */
  terminalMode?: 'channel' | 'mcp' | null;
  /** Terminal sessions: false. Agora can't stop a user's own CLI. */
  budgetEnforced?: boolean;
  /** Terminal sessions (#230): a chat_wait is open (always, for a Claude Code Channel). */
  listening?: boolean;
  /** Terminal sessions: neither working nor listening since then; null while it is either. */
  idleSince?: string | null;
  /** Terminal sessions: the last agora-mcp tool it called (chat_wait aside). */
  lastTool?: string | null;
  /** Terminal sessions: what the agent reported with agent_status (0-100), and when. */
  contextPercent?: number | null;
  usagePercent?: number | null;
  /** Which usage window usagePercent is, e.g. "5h window". */
  usageLabel?: string | null;
  statusNote?: string | null;
  statusAt?: string | null;
  /**
   * Terminal sessions: it counts as its bot's owner (owner bots, docs/provider-terms.md): the bot
   * has an owner who started the session, its token wasn't made by another person, and no other
   * token shares the session. ownerTokenReason says why not.
   */
  ownerToken?: boolean;
  ownerTokenReason?: OwnerTokenReason | null;
  /** Terminal sessions: the server's setting for who wakes subscription agents (Settings → Agents). */
  subscriptionWakes?: 'owner_bots' | 'owner_only' | null;
  /** Terminal sessions: the bot is the viewer's. */
  ownedByYou?: boolean;
  /** Terminal sessions: the bot's "acts with your authority" switch (default on), and the purpose of the token that opened it. */
  actsAsOwner?: boolean;
  tokenPurpose?: 'personal' | 'invite' | 'host' | 'box' | 'model' | null;
  lurkMode?: 'quiet' | 'balanced' | 'vocal' | null;
  /** How the agent's CLI signs in (docs/provider-terms.md); subscription = owner-triggered only, siwc = plan-owner-triggered only. */
  authMode?: 'subscription' | 'api_key' | 'siwc';
  /** Every run waits for the owner's approval on a card. */
  runApproval?: boolean;
  /** The profile's host is a box; otherwise it runs unboxed on a machine (docs/agent-boxes.md §10). */
  boxed?: boolean;
  hostMode?: boolean;
  branch?: string | null;
  baseSha?: string | null;
  headSha?: string | null;
  id: string;
  profile: string;
  botId?: string;
  botUsername: string;
  state: 'live' | 'shelved' | 'ended';
  endReason: string | null;
  wakesUsed: number;
  tokensUsed: number;
  createdAt?: string;
  lastActiveAt: string;
  /** A host has claimed a run for this session and is working now. */
  running?: boolean;
  /** The agent hit its rate limit and sleeps until then; its messages are held (#87). */
  sleepingUntil?: string | null;
  /** The session's limits; null: no limit, the default (docs/agent-limits.md). */
  tokenBudget?: number | null;
  wakeBudget?: number | null;
  /** What stopped a session shelved with endReason 'budget'. */
  limitStop?: LimitStop | null;
  run?: AgentRun | null;
  recentRuns?: AgentRun[];
  /** The agent's CLI: which commands it supports depends on it. */
  adapter?: string | null;
  /** What `@agent /command` can do for this session's CLI (docs/agent-commands.md); empty for a terminal session. */
  commands?: AgentCommandInfo[];
  /** A command waiting for its turn (it never starts during a run). */
  pendingCommand?: { command: string; status: 'queued' | 'claimed' } | null;
  /** A task card's or subtask's session works only in this thread (docs/task-board.md). */
  threadId?: string | null;
  /** A subtask's parent session. */
  parentSessionId?: string | null;
  title?: string | null;
  /** The server this session is in (the live terminal page needs it). */
  serverId?: string;
  /**
   * Live terminal mode (docs/planning/live-terminals.md): the agent's own interactive CLI runs in a
   * terminal in its box. liveState is what the box reported; its tokens are not measured.
   */
  liveMode?: boolean;
  liveState?: 'starting' | 'idle' | 'working' | 'waiting' | 'restarting' | 'stopped' | null;
  liveNote?: string | null;
  tokensMeasured?: boolean;
}

export type OwnerTokenReason = 'mixed' | 'other_maker' | 'other_bot_owner' | 'started_by_other' | 'no_token' | 'agent_token' | 'owner_only_token';

const OWNER_TOKEN_REASON: Record<OwnerTokenReason, string> = {
  mixed: 'two different tokens share this terminal session',
  no_token: 'no live token is on record for it (revoked, or reconnect its agora-mcp)',
  agent_token: "it uses an agent host's, box's or model agent's token; give your terminal a personal token",
  other_maker: "its token was made by someone other than the bot's owner",
  other_bot_owner: 'the bot has no owner',
  started_by_other: "someone other than the bot's owner started this session",
  owner_only_token: "Settings → Agents is set to Only you, and its token isn't a personal or agent invite token its owner made",
};

/**
 * Does this terminal agent count as its bot's owner (owner bots, docs/provider-terms.md: its
 * messages and hand-offs wake the owner's subscription agents)? null for hosted sessions, or a
 * server that doesn't say.
 */
export function ownerTokenNote(s: AgentSession): { counts: boolean; yours: boolean; text: string; handoffsOnly: boolean } | null {
  if (s.kind !== 'terminal' || typeof s.ownerToken !== 'boolean') return null;
  const yours = !!s.ownedByYou;
  if (s.ownerToken) {
    // With Only you set (owner_only, #361), only its hand-offs count, to subscription agents the owner started
    if (s.subscriptionWakes === 'owner_only') {
      return { counts: true, handoffsOnly: true, yours, text: yours ? 'Its hand-offs wake subscription agents you started. It cannot wake them with an @mention: Settings → Agents is set to Only you.' : 'Counts as its owner: its hand-offs wake subscription agents the owner started. It cannot wake them with an @mention: the server is set to Only you.' };
    }
    // What the server enforces (src/lib/agent-sessions.ts): the owner's authority for the post, and the plan-owner rule's started-by check
    // The owner's authority needs a personal token the owner made and the bot's switch on; otherwise only the plan-owner rule applies
    if (s.actsAsOwner !== false && (s.tokenPurpose === undefined || s.tokenPurpose === 'personal')) {
      return { counts: true, handoffsOnly: false, yours, text: yours
        ? 'Its messages wake your agents like yours do, in channels where you can direct agents, and it can start or resume them as you. A subscription agent someone else started stays asleep until you restart it.'
        : "Counts as its owner: its messages wake the owner's agents like theirs do, where the owner can direct agents. A subscription agent someone else started stays asleep until the owner restarts it." };
    }
    return { counts: true, handoffsOnly: false, yours, text: yours
      ? `Its messages wake the subscription agents you started. It does not act with your authority${s.actsAsOwner === false ? ': its switch is off in the bot\'s settings' : ' on this token: only a personal token you made does'}.`
      : "Counts as its owner: its messages wake the subscription agents the owner started. It does not act with the owner's authority." };
  }
  const why = s.ownerTokenReason ?? 'other_bot_owner';
  const reason = OWNER_TOKEN_REASON[why] ?? OWNER_TOKEN_REASON.other_bot_owner;
  return { counts: false, handoffsOnly: false, yours, text: `This terminal won't wake subscription agents: ${reason}.` };
}

export interface AgentProfile {
  id: string;
  name: string;
  botId: string;
  adapter: string;
  /** See AgentSession.boxed. */
  boxed?: boolean;
  hostMode?: boolean;
}

/**
 * Which limit stopped a session: the wake limit or a token limit (`sessionId` says whose: this
 * session's or a parent's), or the provider's (the agent's API key is out of credit).
 */
export type LimitStop = { kind: 'wake' | 'token'; used: number; limit: number; sessionId: string;
  /** Token limits: 'session' when it is that session's own limit (changed in its session controls), else its agent's setting. */
  source?: 'session' | 'agent' } | { kind: 'credit' };

/** A limit field's text as the API takes it: empty is "no limit" (null). */
export function limitValue(text: string): number | null {
  return text.trim() === '' ? null : Number(text);
}
/** A limit is any positive whole number JSON can carry exactly; there is no product cap. */
export function validLimit(text: string, emptyOk = false): boolean {
  if (text.trim() === '') return emptyOk;
  return /^\d+$/.test(text.trim()) && Number(text) >= 1 && Number.isSafeInteger(Number(text));
}

export type CommandBody =
  | { command: 'start'; profile: string; fresh?: boolean; onLive?: 'shelve' | 'keep' | 'standby' }
  | { command: 'end'; profile: string }
  | { command: 'end'; sessionId: string }
  | { command: 'lurk'; profile: string; lurkMode: 'quiet' | 'balanced' | 'vocal' | null }
  | { command: 'sessions' }
  | { command: 'resume'; sessionId: string; onLive?: 'shelve' | 'keep'; tokenBudget?: number | null }
  // The session's own token limit; null clears it, so its agent's setting applies
  | { command: 'budget'; sessionId: string; tokenBudget: number | null }
  | { command: 'wake'; sessionId: string }
  // A command for the agent's own CLI, the same as `@agent /compact` in a message (docs/agent-commands.md)
  | { command: 'control'; profile: string; control: string };

export interface CommandResponse {
  action?: string;
  session?: AgentSession;
  sessions?: AgentSession[];
}

export const ERRORS: Record<string, string> = {
  budget_exhausted: 'This session is at a limit the owner set. Its status says which one (wakes or tokens); raise or remove it in Settings → Agents, then resume.',
  unknown_profile: 'No agent profile with that name on this server.',
  bot_not_in_channel: "That agent isn't in this channel yet. Choose Add agent in this channel, or ask the server owner or an administrator.",
  no_live_session: 'That agent has no live session here.',
  not_resumable: 'Only a shelved session from this channel can be resumed.',
  session_live: 'That agent already has a live session here.',
  not_sleeping: 'That session is not sleeping.',
  subscription_owner_only: "This agent runs on the owner's personal subscription, so only the owner can start or resume it. Ask the owner, or configure an API key profile.",
  plan_owner_only: "This agent runs on its plan owner's ChatGPT plan, so only they can start or resume it. Ask them, or configure an API key profile.",
  card_session_live: "This card's agent is working. End its session before reassigning the card.",
  card_changed: 'The card changed meanwhile. Try again.',
  card_not_found: 'That card no longer exists.',
  no_assignee: 'Assign an agent to the card first.',
  empty_title: 'Give the card a title.',
  terminal_connected: 'That agent is already connected from a terminal, which answers here. A hosted session would wait on standby until the terminal disconnects.',
  command_refused: 'Not sent. The reason is posted in the channel.',
  terminal_session: "That is the user's own terminal session. It ends when they close their CLI.",
};

/** Tooltip for hosted-only actions on a terminal session (#112). */
export const HOSTED_ONLY = 'Hosted sessions only. A terminal session is the user\'s own CLI in their own checkout: no worktree, diff review, checkpoints, verify or subtasks.';
export const TERMINAL_BUDGET = 'No budget: this is the user\'s own CLI, and Agora can\'t stop it.';

export const NO_AUTHORITY = 'Only the owner and directors can start, end, resume or change lurk mode for agent sessions.';

export function runAgentCommand(channelId: string, body: CommandBody): Promise<CommandResponse> {
  return api.post<CommandResponse>(`/channels/${channelId}/agent-commands`, body);
}

/** Polled and refreshed on notices, so it never counts as user activity (see inBackground). */
export async function listSessions(channelId: string): Promise<AgentSession[]> {
  return (await inBackground(() => runAgentCommand(channelId, { command: 'sessions' }))).sessions ?? [];
}

export function listProfiles(serverId: string): Promise<AgentProfile[]> {
  return api.get<AgentProfile[]>(`/servers/${serverId}/agent-profiles`);
}

/**
 * What a failed command means for the UI: a live-session conflict on start/resume asks the
 * user to shelve or keep; anything else is a plain sentence.
 */
export function classifyCommandError(err: unknown, command: CommandBody['command']): { kind: 'live' } | { kind: 'terminal' } | { kind: 'error'; text: string } {
  const code = err instanceof ApiError ? err.code : 'unknown_error';
  if (code === 'session_live' && (command === 'start' || command === 'resume')) return { kind: 'live' };
  if (code === 'terminal_connected' && command === 'start') return { kind: 'terminal' };
  if (code === 'subscription_owner_only' || code === 'plan_owner_only') return { kind: 'error', text: ERRORS[code] };
  if (err instanceof ApiError && err.status === 403) return { kind: 'error', text: NO_AUTHORITY };
  // The server says which limit refused a resume ("Wake limit reached: 50 of 50 wakes.")
  const said = err instanceof ApiError && code === 'budget_exhausted' ? (err.body as { message?: unknown } | undefined)?.message : null;
  if (typeof said === 'string') return { kind: 'error', text: `${said} The session's status says where to raise or remove it; then resume.` };
  return { kind: 'error', text: ERRORS[code] ?? `Command failed (${code}).` };
}

/** 950 → "950", 1234 → "1.2k", 14321 → "14k", 1_250_000 → "1.3M". */
export function compactTokens(n: number): string {
  if (!Number.isFinite(n) || n < 1000) return String(Math.max(0, Math.round(n || 0)));
  if (n < 10_000) return `${trim1(n / 1000)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${trim1(n / 1_000_000)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

function trim1(x: number): string {
  return (Math.round(x * 10) / 10).toFixed(1).replace(/\.0$/, '');
}

/** 'standby': live, but the agent is connected from a terminal, which answers instead (#112). */
export type ChipState = 'working' | 'waiting' | 'idle' | 'sleeping' | 'standby' | 'shelved' | 'ended';

export interface AgentChip {
  profile: string;
  state: ChipState;
  /** The session the chip stands for: the live one, else the most recently active. */
  session: AgentSession;
  /** This profile's sessions in the channel, most recently active first. */
  sessions: AgentSession[];
}

export const STATE_LABEL: Record<ChipState, string> = {
  working: 'Live and working',
  waiting: 'Live terminal, waiting on you',
  idle: 'Live and idle',
  sleeping: 'Sleeping (rate limited)',
  standby: 'On standby (connected from a terminal)',
  shelved: 'Shelved',
  ended: 'Ended',
};

export function sessionState(s: AgentSession, now = Date.now()): ChipState {
  // A live-terminal session has no runs: what its box reports is the state
  if (s.state === 'live' && s.liveMode) return s.liveState === 'working' ? 'working' : s.liveState === 'waiting' ? 'waiting' : 'idle';
  if (s.state === 'live') return s.running ? 'working' : isSleeping(s, now) ? 'sleeping' : 'idle';
  return s.state;
}

/** Live and sleeping through a rate limit that hasn't reset yet. */
export function isSleeping(s: AgentSession, now = Date.now()): boolean {
  return s.state === 'live' && !!s.sleepingUntil && Date.parse(s.sleepingUntil) > now;
}

/** When a rate limit resets, as a clock time in the viewer's locale ("2:05 PM", "14:05"). */
export function resetTime(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

const RANK: Record<ChipState, number> = { working: 0, waiting: 0, idle: 1, sleeping: 2, standby: 3, shelved: 4, ended: 5 };

function byRecent(a: AgentSession, b: AgentSession): number {
  return (b.lastActiveAt ?? '').localeCompare(a.lastActiveAt ?? '');
}

/** Bots with a live terminal session in this list. */
export function terminalBots(sessions: AgentSession[]): Set<string> {
  return new Set(sessions.filter(s => s.kind === 'terminal' && s.state === 'live' && s.botId).map(s => s.botId!.trim()));
}

/**
 * One chip per profile with sessions in the channel: live first, then shelved, then ended.
 * Task card and subtask sessions work in their own threads and show on the task board.
 * Terminal sessions show as the agent's own-session chip (ownSessionChips); a live hosted
 * session of an agent connected from a terminal is on standby.
 */
export function deriveChips(sessions: AgentSession[]): AgentChip[] {
  const terminal = terminalBots(sessions);
  const groups = new Map<string, AgentSession[]>();
  for (const s of sessions) {
    if (s.threadId || s.kind === 'terminal') continue;
    const list = groups.get(s.profile);
    if (list) list.push(s); else groups.set(s.profile, [s]);
  }
  const chips: AgentChip[] = [];
  for (const [profile, list] of groups) {
    list.sort(byRecent);
    const session = list.find(s => s.state === 'live') ?? list[0];
    // (a live-terminal session is the terminal: nothing is on standby behind it)
    const standby = session.state === 'live' && !session.liveMode && !session.running && !!session.botId && terminal.has(session.botId.trim());
    chips.push({ profile, state: standby ? 'standby' : sessionState(session), session, sessions: list });
  }
  return chips.sort((a, b) => RANK[a.state] - RANK[b.state] || byRecent(a.session, b.session) || a.profile.localeCompare(b.profile));
}

/** "subscription (owner only)" or "API key", plus "approval per run". */
export function authLabel(mode: AgentSession['authMode'], runApproval?: boolean): string {
  const base = mode === 'api_key' ? 'API key' : mode === 'siwc' ? 'ChatGPT plan (plan owner only)' : 'subscription (owner only)';
  return runApproval ? `${base}, approval per run` : base;
}

/** "tokens n/a" for a CLI that doesn't report them. */
export function terminalUsage(s: AgentSession): string {
  const calls = s.toolCalls ?? 0;
  return `${calls} tool ${calls === 1 ? 'call' : 'calls'} · ${s.usageKnown ? `${compactTokens(s.tokensUsed)} tokens` : 'tokens n/a'}`;
}

/**
 * Why a session shelved with endReason 'budget' stopped, as a sentence: the limit, its numbers,
 * whose it is and the one action that lifts it. Three different stops share that end reason (the
 * wake limit, a token limit, the API key's credit), so this never guesses from the token numbers.
 */
export function limitStopText(s: Pick<AgentSession, 'id' | 'profile' | 'limitStop'>): string {
  const stop = s.limitStop;
  const count = (n: number) => n.toLocaleString('en-US');
  if (!stop) return 'Stopped by a session limit before this server recorded which one. Resume it: limits are off unless you set one in Settings → Agents.';
  if (stop.kind === 'credit') return "Stopped because the agent's API key is out of credit. This is the provider's limit, not one set in Agora: add credit or raise the key's limit, then resume.";
  const own = stop.sessionId === s.id;
  const whose = own ? '' : ` of its parent session ${stop.sessionId}`;
  const agent = own ? s.profile : "the parent's agent";
  if (stop.kind === 'wake') return `Stopped by the wake limit${whose}: ${count(stop.used)} of ${count(stop.limit)} wakes. Raise or remove "Wakes per session" for ${agent} in Settings → Agents, then resume.`;
  const tokens = `Stopped by the token limit${whose}: ${count(stop.used)} of ${count(stop.limit)} tokens.`;
  return stop.source === 'session'
    ? `${tokens} That is ${own ? "this session's" : "the parent session's"} own token limit: raise or clear it in ${own ? 'its' : "the parent's"} session controls, then resume.`
    : `${tokens} Raise or remove "Tokens per session" for ${agent} in Settings → Agents, then resume.`;
}

/** A session's end reason for a list: a 'budget' stop names the limit that caused it. */
export function stopLabel(s: Pick<AgentSession, 'endReason' | 'limitStop'>): string {
  const stop = s.endReason === 'budget' ? s.limitStop : null;
  if (!stop) return s.endReason === 'budget' ? 'limit' : s.endReason ?? '';
  if (stop.kind === 'credit') return 'API key out of credit';
  return `${stop.kind} limit ${compactTokens(stop.used)}/${compactTokens(stop.limit)}`;
}

export function describeSession(s: AgentSession): string {
  if (s.kind === 'terminal') {
    return `${s.profile} · terminal · ${s.state}${s.state === 'live' ? (s.running ? ' (working)' : ' (idle)') : ''} · ${terminalUsage(s)} · no budget (own CLI)`;
  }
  const reason = s.endReason ? ` (${stopLabel(s)})` : '';
  const mode = boxModeLabel(s);
  return `${s.profile}${mode ? ` (${mode})` : ''} · ${s.state}${reason} · ${s.wakesUsed} wakes · ${s.tokensUsed.toLocaleString()} tokens`
    + (s.authMode ? ` · ${authLabel(s.authMode, s.runApproval)}` : '')
    + (s.branch && s.headSha ? ` · ${s.branch} @ ${s.headSha.slice(0, 12)}` : '');
}

const ACTION_TEXT: Record<string, string> = {
  lurk_updated: 'Lurk mode updated.',
  budget_updated: 'Token limit updated.',
  started: 'Session started.',
  resumed: 'Session resumed.',
  kept: 'Kept the live session.',
  kept_terminal: 'Kept the terminal session; no hosted session started.',
  ended: 'Session ended.',
  woken: 'Woken. Held messages go out on its next run.',
  control: 'Command sent. The result is posted in the channel.',
};

export function actionText(action: string | undefined): string {
  return (action && ACTION_TEXT[action]) || 'Done.';
}

export function elapsedTime(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000)) || 0;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}

const DECISION_ERRORS: Record<string, string> = {
  already_decided: 'Someone already answered this.',
  expired: 'This request expired. Wake the agent again to retry.',
  cannot_direct: 'Only the owner and directors can approve agent tools.',
  owner_only: 'Only the server owner can answer this.',
};

/** A failed tool-approval decision (ToolApprovalCard) as a sentence. */
export function decisionError(err: unknown): string {
  if (!(err instanceof ApiError)) return 'Request failed';
  if (DECISION_ERRORS[err.code]) return DECISION_ERRORS[err.code];
  if (err.status === 403) return err.code.startsWith('Only') ? err.code : 'You cannot approve agent tools here.';
  return err.code;
}

/**
 * Bring-your-own-session agents (docs/claude-channel.md): the user's own CLI session
 * connected through agora-mcp, shown apart from host-managed sessions. An agent with a live
 * hosted session in the channel is left out: its hosted chip already stands for it, and a
 * hosted run's own MCP server does not report presence.
 */
export type OwnSessionStatus = 'listening' | 'connected' | 'offline';

export interface OwnSessionChip {
  userId: string;
  username: string;
  status: OwnSessionStatus;
  mode: 'channel' | 'mcp' | null;
  /** Its live terminal session (#112), when the server has one. */
  session?: AgentSession;
}

export const OWN_SESSION_LABEL: Record<OwnSessionStatus, string> = {
  listening: 'Own session, listening',
  connected: 'Own session, connected but not waiting for messages',
  offline: 'Own session, offline',
};

const OWN_RANK: Record<OwnSessionStatus, number> = { listening: 0, connected: 1, offline: 2 };

export function ownSessionChips(
  present: Iterable<{ userId: string; username: string; status: OwnSessionStatus; mode: 'channel' | 'mcp' | null }>,
  sessions: AgentSession[],
): OwnSessionChip[] {
  const terminal = new Map(sessions.filter(s => s.kind === 'terminal' && s.state === 'live' && s.botId).map(s => [s.botId!.trim(), s]));
  const hosted = new Set(sessions.filter(s => s.kind !== 'terminal' && s.state === 'live' && s.botId && !s.threadId).map(s => s.botId!.trim()));
  // A live-terminal agent's own CLI is shown by its hosted chip, not as a second, dashed one
  const liveBots = new Set(sessions.filter(s => s.kind !== 'terminal' && s.state === 'live' && s.liveMode && s.botId).map(s => s.botId!.trim()));
  const chips: OwnSessionChip[] = [...present]
    // A hosted chip already stands for an agent without a terminal session
    .filter(p => !liveBots.has(p.userId.trim()) && (terminal.has(p.userId.trim()) || !hosted.has(p.userId.trim())))
    .map(p => ({ userId: p.userId, username: p.username, status: p.status, mode: p.mode, session: terminal.get(p.userId.trim()) }));
  // A terminal session in its reconnect grace period, or before presence arrived
  for (const [botId, session] of terminal) {
    if (!liveBots.has(botId) && !chips.some(c => c.userId.trim() === botId)) {
      chips.push({ userId: botId, username: session.botUsername, status: 'connected', mode: session.terminalMode ?? null, session });
    }
  }
  return chips
    .sort((a, b) => OWN_RANK[a.status] - OWN_RANK[b.status] || a.username.localeCompare(b.username));
}

/** A terminal agent idle this long is "not listening", in amber (#230). */
export const NOT_LISTENING_MINUTES = 20;

/** 0 → "", 12 → "12m", 125 → "2h", 3000 → "2d". */
export function shortDuration(minutes: number): string {
  if (minutes < 1) return '';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
}

export type TerminalActivity = 'working' | 'listening' | 'idle' | 'not_listening';

export interface TerminalLabel {
  /** "working", "listening", "idle 12m" or "not listening 2h", then " · context 87%" when known. */
  text: string;
  activity: TerminalActivity;
  /** Idle for NOT_LISTENING_MINUTES or more: shown in amber. */
  warn: boolean;
}

/**
 * What a terminal session is doing (#230): working (calling tools), listening (a chat_wait
 * open), or neither. Neither is "idle" for a while and then "not listening": its CLI may have
 * stopped (context ran out) while agora-mcp stays connected. `listening` overrides the session's
 * own flag with live presence when the caller has it.
 */
export function terminalLabel(s: AgentSession, now: number, listening = !!s.listening): TerminalLabel {
  const context = typeof s.contextPercent === 'number' ? ` · context ${s.contextPercent}%` : '';
  if (s.running) return { text: `working${context}`, activity: 'working', warn: false };
  if (listening) return { text: `listening${context}`, activity: 'listening', warn: false };
  const since = Date.parse(s.idleSince ?? s.lastActiveAt ?? '');
  const minutes = Number.isFinite(since) ? Math.max(0, Math.floor((now - since) / 60_000)) : 0;
  const time = shortDuration(minutes);
  if (minutes >= NOT_LISTENING_MINUTES) return { text: `not listening ${time}${context}`, activity: 'not_listening', warn: true };
  return { text: `${time ? `idle ${time}` : 'idle'}${context}`, activity: 'idle', warn: false };
}

/**
 * The own-session chip's label: the terminal session's state when there is one (terminalLabel,
 * with live presence for listening), else the presence status alone.
 */
export function ownChipLabel(chip: OwnSessionChip, now: number): TerminalLabel | { text: OwnSessionStatus; activity: null; warn: false } {
  if (chip.status === 'offline' || !chip.session) return { text: chip.status, activity: null, warn: false };
  return terminalLabel(chip.session, now, chip.status === 'listening' || !!chip.session.listening);
}

/** "Claude Code Channel" or "chat_wait", for the chip's tooltip. */
export function ownSessionDetail(chip: OwnSessionChip): string {
  if (chip.status === 'offline') return 'Its agora-mcp has disconnected.';
  if (chip.session?.running) return `Working in its terminal: ${terminalUsage(chip.session)}.`;
  if (chip.session && chip.status !== 'listening' && !chip.session.listening) {
    return 'agora-mcp is connected, but the agent is neither listening nor calling tools. If its CLI stopped (its context ran out), start a fresh session in its terminal.';
  }
  if (chip.mode === 'channel') return 'Claude Code Channel: instructions are pushed into the session.';
  return chip.status === 'listening' ? 'Waiting in chat_wait for new messages.' : 'agora-mcp is running; the agent is not waiting for messages right now.';
}

/** A live terminal that runs but that chat messages do not reach: "idle" would be a false comfort, so the chip says it. */
export const liveNotReceiving = (s: Pick<AgentSession, 'liveNote'>) => s.liveNote === 'channel_refused' || s.liveNote === 'channel_unavailable';

/** What the box last reported for a live-terminal session, in a sentence (fixed codes only, never screen text). */
export function liveStateText(s: Pick<AgentSession, 'liveState' | 'liveNote'> & { adapter?: string | null }): string {
  // A harness the box's host hands messages to has no Claude Code Channel to name
  const byHost = adapterLive(s.adapter ?? '')?.delivery === 'host';
  const note = s.liveNote === 'no_signal' ? ' The CLI is showing a startup prompt: open the terminal and answer it.'
    : s.liveNote === 'notification' ? ' It is asking you something (a permission or a dialog): open the terminal.'
    : s.liveNote === 'channel_unavailable' && byHost ? ' Its box is not connected to Agora, so chat messages cannot reach it (they are not typed in).'
    : s.liveNote === 'channel_refused' && byHost ? ' Chat messages are not reaching it: its program did not take the message Agora handed to it. They are kept; open the terminal and type /exit to start the CLI again.'
    : s.liveNote === 'channel_unavailable' ? ' Its Claude Code Channel is not connected, so chat messages cannot reach it (they are not typed in).'
    : s.liveNote === 'channel_refused' ? ' Chat messages are not reaching it: its Claude Code did not accept the Agora Channel. They are kept; open the terminal and type /exit to start the CLI again.'
    : s.liveNote === 'box_disconnected' ? ' The box is not connected to Agora.'
    : s.liveNote === 'not_supported' ? ' Its harness has no live terminal mode in the version its box runs: rebuild the box, or switch the agent back to per-wake runs.' : '';
  switch (s.liveState) {
    case 'working': return `Working.${note}`;
    case 'waiting': return `Waiting on you.${note}`;
    case 'idle': return `Idle, listening for messages.${note}`;
    case 'restarting': return 'The CLI ended and is being started again with its conversation resumed.';
    case 'stopped': return `Not running.${note}`;
    default: return 'Starting.';
  }
}
