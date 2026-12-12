import { api, ApiError, inBackground } from '../../lib/api';
import type { AgentProfile, AgentSession, CommandBody, CommandResponse } from './agentSessionTypes';

/** A limit field's text as the API takes it: empty is "no limit" (null). */
export function limitValue(text: string): number | null {
  return text.trim() === '' ? null : Number(text);
}
/** A limit is any positive whole number JSON can carry exactly; there is no product cap. */
export function validLimit(text: string, emptyOk = false): boolean {
  if (text.trim() === '') return emptyOk;
  return /^\d+$/.test(text.trim()) && Number(text) >= 1 && Number.isSafeInteger(Number(text));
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
