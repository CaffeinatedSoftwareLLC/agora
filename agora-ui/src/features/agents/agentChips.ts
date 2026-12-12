import { boxModeLabel } from '../boxes/boxRules';
import type { AgentChip, AgentSession, ChipState, OwnSessionChip, OwnSessionStatus } from './agentSessionTypes';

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
function terminalBots(sessions: AgentSession[]): Set<string> {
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

export function elapsedTime(startedAt: string, now: number): string {
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000)) || 0;
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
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
