import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import type { Socket } from 'socket.io-client';
import { createLivePreviewSocket } from '../../../lib/socketFactory';
import { Button } from '../../../components/ui/Button';
import type { LiveState } from './liveRules';
import { PREVIEW_FONT_PX, myTerminalsApi, previewExitText, previewGoneText, previewScale, terminalPath, tileStatus, type MyTerminal } from './myTerminals';

/**
 * "My terminals" (docs/planning/live-terminals.md): one tile for each live terminal that is the
 * signed-in person's own, with a small read-only picture of its screen. Nobody else's terminal is
 * ever here: the list and every screen are checked on the server against the owner of the agent's box.
 *
 * All the screens come over ONE socket (createLivePreviewSocket). This page sends that socket one
 * thing only, the list of screens it shows. It has no way to type: the screens are drawn with input
 * switched off, nothing the terminal widget produces is sent anywhere, and the server has no input
 * handler on this socket at all. To type, a tile opens that terminal's own page.
 *
 * As on the terminal's own page, nothing an agent's screen prints can write the clipboard, change
 * this page, follow a link or get an answer to a terminal query.
 */

const THEME = { background: '#0b0f14', foreground: '#d6deeb', cursor: '#0b0f14', selectionBackground: '#0b0f14' };
/** How often the list is read again (new terminals, ended ones, states of screens that are not shown) */
const REFRESH_MS = 15_000;

/** What the page can do to one tile's screen. */
interface Screen { open(cols: number, rows: number): void; write(data: Uint8Array): void; resize(cols: number, rows: number): void }
type Live = { state: LiveState; note: string | null; controlsBy: string | null; held: boolean };
type Conn = 'connecting' | 'live' | 'ended';

export function MyTerminalsPage() {
  const [terminals, setTerminals] = useState<MyTerminal[] | null>(null);
  const [error, setError] = useState('');
  const [link, setLink] = useState<Conn>('connecting');
  const [linkMessage, setLinkMessage] = useState('');
  // What the socket has said since the list was read: fresher than the list
  const [live, setLive] = useState<Record<string, Live>>({});
  const [gone, setGone] = useState<Record<string, string>>({});
  const [shown, setShown] = useState<Record<string, boolean>>({});
  const [connectKey, setConnectKey] = useState(1);
  const screens = useRef(new Map<string, Screen>());
  const socketRef = useRef<Socket | null>(null);
  const idsRef = useRef<string[]>([]);
  // True between the hub's `preview:ready` on the current socket and that socket's end
  const readyRef = useRef(false);

  const load = useCallback(async () => {
    try {
      const list = await myTerminalsApi.list();
      setTerminals(list);
      setError('');
    } catch {
      setError('Could not reach Agora.');
      setTerminals(t => t ?? []);
    }
  }, []);

  // Reading the list on arrival sets state before it fetches: the page starts with no list and this is what fills it
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); const timer = setInterval(() => { void load(); }, REFRESH_MS); return () => clearInterval(timer); }, [load]);

  const ids = (terminals ?? []).filter(t => t.hostConnected && !t.needsUpdate).map(t => t.sessionId);
  const idsKey = ids.join(',');
  const any = ids.length > 0;

  // The one socket lives while there is at least one screen to show
  useEffect(() => {
    if (!any || connectKey === 0) return;
    let finished = false;
    const end = (text: string) => {
      if (finished) return;
      finished = true;
      readyRef.current = false;
      setLink('ended'); setLinkMessage(text); setShown({}); setConnectKey(0);
    };
    const socket = createLivePreviewSocket();
    socketRef.current = socket;
    const bytes = (d: ArrayBuffer | Uint8Array) => new Uint8Array(d);
    // Ready: ask for the screens the page shows now. Every socket asks on its own ready, whatever the page's state was before
    // (a list that went empty and filled again starts a new socket while `link` still says 'live')
    socket.on('preview:ready', () => { readyRef.current = true; setLink('live'); socket.emit('preview:watch', { sessionIds: idsRef.current }); });
    socket.on('preview:open', (m: { sessionId: string; cols: number; rows: number } & Live) => {
      screens.current.get(m.sessionId)?.open(m.cols, m.rows);
      setShown(s => ({ ...s, [m.sessionId]: true }));
      setGone(g => { if (!(m.sessionId in g)) return g; const next = { ...g }; delete next[m.sessionId]; return next; });
      setLive(l => ({ ...l, [m.sessionId]: { state: m.state, note: m.note, controlsBy: m.controlsBy, held: m.held } }));
    });
    // The replay (what is on the screen now) comes first, then live output
    socket.on('preview:replay', (sessionId: string, d: ArrayBuffer | Uint8Array) => screens.current.get(sessionId)?.write(bytes(d)));
    socket.on('preview:output', (sessionId: string, d: ArrayBuffer | Uint8Array) => screens.current.get(sessionId)?.write(bytes(d)));
    socket.on('preview:size', (m: { sessionId: string; cols: number; rows: number }) => screens.current.get(m.sessionId)?.resize(m.cols, m.rows));
    socket.on('preview:state', (m: { sessionId: string; state: LiveState; note: string | null }) =>
      setLive(l => {
        const was: Live | undefined = l[m.sessionId];
        return { ...l, [m.sessionId]: { controlsBy: was?.controlsBy ?? null, held: was?.held ?? false, state: m.state, note: m.note } };
      }));
    socket.on('preview:controls', (m: { sessionId: string; by: string | null; held: boolean }) =>
      setLive(l => (l[m.sessionId] ? { ...l, [m.sessionId]: { ...l[m.sessionId], controlsBy: m.by, held: m.held } } : l)));
    socket.on('preview:gone', (m: { sessionId: string; reason?: string }) => {
      setShown(s => ({ ...s, [m.sessionId]: false }));
      setGone(g => ({ ...g, [m.sessionId]: m.reason ?? '' }));
      // A terminal that changed hands is not this person's any more: the list says so on its next read
      if (m.reason === 'access_changed' || m.reason === 'forbidden') void load();
    });
    socket.on('live:exit', (m: { reason?: string }) => end(previewExitText(m?.reason)));
    socket.on('connect_error', (err: Error) => end(previewExitText(err.message)));
    socket.on('disconnect', () => end('The connection for the screens ended.'));
    socket.connect();
    return () => {
      finished = true;
      readyRef.current = false;
      socket.disconnect();
      socketRef.current = null;
    };
  }, [any, connectKey, load]);

  // The screens the page shows now: asked for again whenever the list changes (the hub ignores the ones it already sends)
  useEffect(() => {
    idsRef.current = idsKey ? idsKey.split(',') : [];
    const socket = socketRef.current;
    if (socket?.connected && readyRef.current) socket.emit('preview:watch', { sessionIds: idsRef.current });
  }, [idsKey]);

  const register = useCallback((sessionId: string, screen: Screen | null) => {
    if (screen) screens.current.set(sessionId, screen); else screens.current.delete(sessionId);
  }, []);

  return (
    <div className="min-h-dvh bg-bg text-text" data-testid="my-terminals-page">
      {/* Page chrome, drawn here: nothing an agent's screen prints can reach it */}
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-border bg-surface px-4 py-2">
        <h1 className="text-sm font-semibold">My terminals</h1>
        <span className="text-xs text-text-muted">Your agents&apos; live terminals. Only you see them.</span>
        <span className="grow" />
        <Link to="/app" className="inline-flex min-h-11 items-center text-xs text-text-muted underline md:min-h-8">Back to Agora</Link>
      </header>

      {terminals === null && <p className="p-6 text-sm text-text-muted" role="status">Looking for your terminals…</p>}
      {error && <p className="px-4 py-2 text-sm text-danger" role="alert">{error}</p>}

      {terminals !== null && terminals.length === 0 && !error && (
        <div className="max-w-xl p-6 text-sm" data-testid="my-terminals-empty">
          <p className="font-semibold">You have no live terminal right now.</p>
          <p className="mt-2 text-text-muted">
            A terminal appears here when an agent whose box is yours runs in live terminal mode and has a session started.
            Set the mode in Settings → Agents → the agent → How it runs, then start it in a channel with <span className="font-mono">/start</span>.
          </p>
        </div>
      )}

      {link === 'ended' && terminals !== null && terminals.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface px-4 py-2 text-xs" data-testid="my-terminals-ended">
          <span role="status">{linkMessage}</span>
          <Button variant="secondary" className="min-h-11 md:min-h-8" onClick={() => { setLink('connecting'); setLinkMessage(''); setConnectKey(k => k + 1); }}>Show the screens again</Button>
        </div>
      )}

      {terminals !== null && terminals.length > 0 && (
        <ul className="grid grid-cols-1 gap-3 p-3 md:grid-cols-2 xl:grid-cols-3" aria-label="Your live terminals">
          {terminals.map(t => {
            const now = live[t.sessionId];
            const merged = now ? { ...t, ...now } : t;
            return (
              <li key={t.sessionId}>
                <TerminalTile terminal={merged} shown={!!shown[t.sessionId]} gone={gone[t.sessionId] ?? null} register={register} />
              </li>
            );
          })}
        </ul>
      )}

      {terminals !== null && terminals.length > 0 && (
        <p className="px-4 pb-4 text-[11px] text-text-muted" data-testid="my-terminals-footnote">
          The screens are pictures: you cannot type here. Open a terminal to take its keyboard. What a screen shows is the agent&apos;s own output.
        </p>
      )}
    </div>
  );
}

/** One terminal: who and where, its state in words, and its screen, scaled to the tile. The whole tile opens the terminal's own page. */
function TerminalTile({ terminal: t, shown, gone, register }: {
  terminal: MyTerminal; shown: boolean; gone: string | null; register: (sessionId: string, screen: Screen | null) => void;
}) {
  const frame = useRef<HTMLDivElement>(null);
  const holder = useRef<HTMLDivElement>(null);
  const status = tileStatus(t);
  const canShow = t.hostConnected && !t.needsUpdate;

  useEffect(() => {
    const el = holder.current, outer = frame.current;
    if (!el || !outer || !canShow) return;
    const term = new Terminal({
      // A picture of the screen: no input, no cursor to draw attention, no scrollback to hold
      disableStdin: true, cursorBlink: false, cursorStyle: 'bar', cursorInactiveStyle: 'none', scrollback: 0, fontSize: PREVIEW_FONT_PX,
      convertEol: false, allowProposedApi: false, theme: THEME,
      fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      linkHandler: { activate: () => {}, allowNonHttpProtocols: false },
      windowOptions: {},
    });
    term.open(el);
    term.onTitleChange(() => {});
    // The screen is drawn at its real size in columns and rows, then shrunk to the tile's width
    const fit = () => {
      const screen = el.querySelector<HTMLElement>('.xterm-screen');
      const w = screen?.offsetWidth ?? 0, h = screen?.offsetHeight ?? 0;
      const scale = previewScale(outer.clientWidth, w);
      el.style.transform = `scale(${scale})`;
      outer.style.height = h > 0 ? `${Math.ceil(h * scale)}px` : '';
    };
    const observer = new ResizeObserver(() => fit());
    observer.observe(outer);
    register(t.sessionId, {
      open(cols, rows) { term.reset(); term.resize(cols, rows); fit(); },
      write(data) { term.write(data); },
      resize(cols, rows) { term.resize(cols, rows); fit(); },
    });
    return () => {
      register(t.sessionId, null);
      observer.disconnect();
      term.dispose();
    };
  }, [t.sessionId, canShow, register]);

  return (
    <Link to={terminalPath(t)} data-testid="terminal-tile" data-session={t.sessionId} data-state={t.state}
      aria-label={`Open ${t.profile}'s terminal in #${t.channelName}: ${status.label}`}
      className="block overflow-hidden rounded-lg border border-border bg-surface hover:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
        <span className="text-sm font-semibold">{t.profile}</span>
        <span className="rounded bg-bg px-1.5 py-0.5 text-xs font-medium" data-testid="tile-state">{status.label}</span>
        <span className="text-xs text-text-muted">#{t.channelName} · {t.serverName}</span>
      </div>
      {status.detail && <p className="px-3 pb-2 text-xs text-warn" data-testid="tile-detail">{status.detail}</p>}
      {/* The screen is a picture: it takes no pointer or key, and screen readers get the words above instead */}
      <div ref={frame} className="pointer-events-none overflow-hidden" style={{ background: THEME.background }} aria-hidden="true" data-testid="tile-screen">
        <div ref={holder} className="inline-block origin-top-left" />
      </div>
      {canShow && !shown && (
        <p className="px-3 py-2 text-xs text-text-muted" data-testid="tile-noscreen">{gone !== null ? previewGoneText(gone) : 'Getting the screen…'}</p>
      )}
      <p className="border-t border-border px-3 py-2 text-xs text-accent">Open the terminal</p>
    </Link>
  );
}
