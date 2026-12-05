import { useEffect, useState } from 'react';
import { api } from '../../../lib/api';
import { liveNoteText, liveStateLabel, type LiveState } from './liveRules';

/**
 * "My terminals" (docs/planning/live-terminals.md): the live terminals that are the signed-in
 * person's own, in every server they are in. A terminal belongs to the owner of its agent's box;
 * nobody else sees it, so nobody else's is ever in this list.
 */

export interface MyTerminal {
  sessionId: string; serverId: string; serverName: string; channelId: string; channelName: string;
  profile: string; harness: string; boxId: string | null; boxName: string | null;
  state: LiveState; note: string | null; hostConnected: boolean; needsUpdate: boolean;
  controlsBy: string | null; held: boolean; wakesUsed: number; tokensMeasured: boolean; tokensUsed?: number;
  /** How a chat message reaches this harness's CLI: through the CLI's own MCP server, or delivered by the box's host. Null: no live mode known */
  delivery: 'mcp' | 'host' | null;
}

export const myTerminalsApi = {
  list: () => api.get<{ terminals: MyTerminal[] }>('/live-terminals').then(r => r.terminals),
};

/** The page of one terminal, where its owner can take the keyboard. */
export const terminalPath = (t: { serverId: string; sessionId: string }) => `/live-terminal/${t.serverId}/${t.sessionId}`;

/** What a tile says under the agent's name, in the same words as the chip and the terminal page. */
export function tileStatus(t: Pick<MyTerminal, 'state' | 'note' | 'hostConnected' | 'needsUpdate' | 'controlsBy' | 'held'> & { delivery?: MyTerminal['delivery'] }): { label: string; detail: string | null } {
  if (t.needsUpdate) return { label: 'Needs an update', detail: 'This agent\'s box is older than live terminals. Rebuild the box.' };
  if (!t.hostConnected) return { label: 'Not connected', detail: 'The box is not connected to Agora.' };
  const label = liveStateLabel(t.state);
  if (t.controlsBy) return { label, detail: `${t.controlsBy} has the keyboard. Chat messages to this agent are held meanwhile.` };
  // The words follow how a message reaches this harness: a Claude Code Channel, or the box's host handing it over
  return { label, detail: liveNoteText(t.note, t.delivery) };
}

/** Why a tile shows no screen, as the hub names it. */
const GONE_TEXT: Record<string, string> = {
  not_running: 'No screen yet: the terminal is not running right now.',
  access_changed: 'This terminal is no longer yours to see.',
  forbidden: 'This terminal is no longer yours to see.',
};
export const previewGoneText = (reason: string | null | undefined) => (reason && GONE_TEXT[reason]) || 'The screen is not available right now.';

const PREVIEW_EXIT_TEXT: Record<string, string> = {
  viewer_stalled: 'This page stopped reading the screens, so they were paused. Show them again to go on.',
  session_ended: 'Your Agora session ended. Sign in again to see the screens.',
  access_changed: 'Your access changed.',
  server_stopped: 'Agora stopped.',
  too_many_viewers: 'This page is open in too many tabs. Close one, then show the screens again.',
  origin_not_allowed: 'Open this page from this site\'s own pages.',
  'Authentication required': 'Sign in again to see the screens.',
};
export const previewExitText = (reason: string | null | undefined) => (reason && PREVIEW_EXIT_TEXT[reason]) || 'The connection for the screens ended.';

/** Screens are drawn at this font size and then scaled to the tile's width. */
export const PREVIEW_FONT_PX = 11;
/** How far a screen of `cols` columns must shrink to fit `width` pixels (never enlarged). */
export function previewScale(width: number, screenWidth: number): number {
  if (!(width > 0) || !(screenWidth > 0)) return 1;
  return Math.min(1, width / screenWidth);
}

/**
 * How many live terminals the signed-in person has, for the menu entry (shown only when there is
 * at least one). Asked once when the menu's owner mounts and again every minute; a failure reads as none.
 */
export function useMyTerminalCount(enabled = true): number {
  const [count, setCount] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    const ask = () => { myTerminalsApi.list().then(list => { if (!stopped) setCount(list.length); }).catch(() => { if (!stopped) setCount(0); }); };
    ask();
    const timer = setInterval(ask, 60_000);
    return () => { stopped = true; clearInterval(timer); };
  }, [enabled]);
  return count;
}
