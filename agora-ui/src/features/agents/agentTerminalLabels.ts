import { adapterLive } from '../boxes/boxRules';
import { terminalUsage } from './agentChips';
import type { AgentSession, OwnerTokenReason, OwnSessionChip, OwnSessionStatus, TerminalLabel } from './agentSessionTypes';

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

/** A terminal agent idle this long is "not listening", in amber (#230). */
const NOT_LISTENING_MINUTES = 20;

/** 0 → "", 12 → "12m", 125 → "2h", 3000 → "2d". */
function shortDuration(minutes: number): string {
  if (minutes < 1) return '';
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 48 * 60) return `${Math.floor(minutes / 60)}h`;
  return `${Math.floor(minutes / (24 * 60))}d`;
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

