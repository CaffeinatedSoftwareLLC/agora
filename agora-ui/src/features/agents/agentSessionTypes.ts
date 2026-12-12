/** Types of the agent session data (see agentSessions.ts for what the other files hold). */

export type OwnerTokenReason = 'mixed' | 'other_maker' | 'other_bot_owner' | 'started_by_other' | 'no_token' | 'agent_token' | 'owner_only_token';

export interface AgentRun {
  id: string;
  status: 'claimed' | 'succeeded' | 'failed' | 'expired';
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  changedPaths: string[];
}

interface AgentCommandInfo { name: string; summary: string; ownerOnly: boolean }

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

type TerminalActivity = 'working' | 'listening' | 'idle' | 'not_listening';


export interface TerminalLabel {
  /** "working", "listening", "idle 12m" or "not listening 2h", then " · context 87%" when known. */
  text: string;
  activity: TerminalActivity;
  /** Idle for NOT_LISTENING_MINUTES or more: shown in amber. */
  warn: boolean;
}
