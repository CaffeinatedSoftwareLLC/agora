/* eslint-disable @typescript-eslint/no-explicit-any -- the fakes stand in for xterm and Socket.IO */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { api } from '../../../lib/api';
import { previewScale, tileStatus, type MyTerminal } from './myTerminals';

const { terms, sockets, FakeTerm, FakeSocket } = vi.hoisted(() => {
  const terms: any[] = [];
  class FakeTerm {
    cols = 80; rows = 24; options: any; el: Element | null = null;
    written: Uint8Array[] = []; resized: Array<[number, number]> = []; resets = 0; disposed = false;
    handlers: Record<string, unknown> = {};
    constructor(options: any) { this.options = options; terms.push(this); }
    open(el: Element) { this.el = el; }
    write(d: Uint8Array) { this.written.push(d); }
    resize(c: number, r: number) { this.cols = c; this.rows = r; this.resized.push([c, r]); }
    reset() { this.resets++; this.written = []; }
    dispose() { this.disposed = true; }
    onData(cb: unknown) { this.handlers.data = cb; }
    onBinary(cb: unknown) { this.handlers.binary = cb; }
    onTitleChange(cb: unknown) { this.handlers.title = cb; }
  }
  class FakeSocket {
    connected = false; emitted: Array<[string, unknown]> = []; handlers: Record<string, (...a: any[]) => void> = {};
    on(e: string, cb: (...a: any[]) => void) { this.handlers[e] = cb; return this; }
    emit(e: string, p?: unknown) { this.emitted.push([e, p]); return this; }
    connect() { queueMicrotask(() => { this.connected = true; this.handlers.connect?.(); }); }
    disconnect() { this.connected = false; }
    fire(e: string, ...a: any[]) { this.handlers[e]?.(...a); }
  }
  return { terms, sockets: [] as FakeSocket[], FakeTerm, FakeSocket };
});
vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerm }));
vi.mock('../../../lib/socketFactory', () => ({ createLivePreviewSocket: () => { const s = new FakeSocket(); sockets.push(s); return s; } }));

import { MyTerminalsPage } from './MyTerminalsPage';

const A = 'A'.repeat(26), B = 'B'.repeat(26), SRV = 'S'.repeat(26);
const terminal = (over: Partial<MyTerminal> = {}): MyTerminal => ({
  sessionId: A, serverId: SRV, serverName: 'Home', channelId: 'C'.repeat(26), channelName: 'general', profile: 'cc', harness: 'claude',
  boxId: 'X'.repeat(26), boxName: 'cc', state: 'idle', note: null, hostConnected: true, needsUpdate: false, controlsBy: null, held: false,
  wakesUsed: 0, tokensMeasured: false, delivery: 'mcp', ...over,
});
const renderPage = () => render(
  <MemoryRouter initialEntries={['/terminals']}>
    <Routes>
      <Route path="/terminals" element={<MyTerminalsPage />} />
      <Route path="/live-terminal/:serverId/:sessionId" element={<p data-testid="one-terminal">the terminal&apos;s own page</p>} />
    </Routes>
  </MemoryRouter>);
const sent = (s: any, event: string) => s.emitted.filter(([e]: [string]) => e === event).map(([, p]: [string, unknown]) => p);
const tile = (id: string) => screen.getAllByTestId('terminal-tile').find(el => el.getAttribute('data-session') === id)!;
/** The page is up, its one socket is connected and the hub has said it is ready */
const open = async (list: MyTerminal[]) => {
  get.mockResolvedValue({ terminals: list });
  renderPage();
  await waitFor(() => expect(sockets).toHaveLength(1));
  await waitFor(() => expect(sockets[0].connected).toBe(true));
  act(() => sockets[0].fire('preview:ready', { max: 24 }));
  return sockets[0];
};

let get: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  terms.length = 0; sockets.length = 0;
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  get = vi.spyOn(api, 'get');
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.useRealTimers(); });

it('says in plain words when the person has no live terminal, and opens no socket', async () => {
  get.mockResolvedValue({ terminals: [] });
  renderPage();
  expect(await screen.findByTestId('my-terminals-empty')).toHaveTextContent('You have no live terminal right now.');
  expect(get).toHaveBeenCalledWith('/live-terminals');
  expect(sockets).toHaveLength(0);
  expect(terms).toHaveLength(0);
});

it('shows a tile per terminal with the agent, the channel and its state in words, over one socket for all of them', async () => {
  const s = await open([terminal(), terminal({ sessionId: B, profile: 'oc', channelName: 'build', state: 'waiting', note: 'notification' })]);
  expect(sockets).toHaveLength(1);
  expect(screen.getAllByTestId('terminal-tile')).toHaveLength(2);
  expect(within(tile(A)).getByTestId('tile-state')).toHaveTextContent('Idle');
  expect(tile(A)).toHaveTextContent('#general · Home');
  expect(within(tile(B)).getByTestId('tile-state')).toHaveTextContent('Waiting on you');
  expect(within(tile(B)).getByTestId('tile-detail')).toHaveTextContent('The CLI is asking you something');
  // One ask names every screen the page shows
  expect(sent(s, 'preview:watch')).toEqual([{ sessionIds: [A, B] }]);
  expect(within(tile(A)).getByTestId('tile-noscreen')).toHaveTextContent('Getting the screen…');
});

it('draws each screen from its own bytes: the replay, then output, at the size the hub names', async () => {
  const s = await open([terminal(), terminal({ sessionId: B, profile: 'oc' })]);
  const [ta, tb] = terms;
  act(() => {
    s.fire('preview:open', { sessionId: A, state: 'working', note: null, cols: 100, rows: 30, controlsBy: null, held: false, hostConnected: true });
    s.fire('preview:replay', A, new Uint8Array([97]));
    s.fire('preview:output', A, new Uint8Array([98]));
    s.fire('preview:output', B, new Uint8Array([99]));
    s.fire('preview:size', { sessionId: A, cols: 90, rows: 20 });
  });
  expect(ta.resized).toEqual([[100, 30], [90, 20]]);
  expect(ta.written.map((d: Uint8Array) => d[0])).toEqual([97, 98]);
  expect(tb.written.map((d: Uint8Array) => d[0])).toEqual([99]);
  expect(within(tile(A)).getByTestId('tile-state')).toHaveTextContent('Working');
  expect(within(tile(A)).queryByTestId('tile-noscreen')).toBeNull();
  // State and the keyboard's holder follow the socket, not the list's last read
  act(() => {
    s.fire('preview:state', { sessionId: A, state: 'idle', note: 'channel_refused' });
    s.fire('preview:controls', { sessionId: A, by: 'eryk', held: true });
  });
  expect(within(tile(A)).getByTestId('tile-state')).toHaveTextContent('Idle');
  expect(within(tile(A)).getByTestId('tile-detail')).toHaveTextContent('eryk has the keyboard');
});

it('a tile is a picture: input is off, nothing the widget produces is wired to the socket, and the page sends only the list of screens', async () => {
  const s = await open([terminal()]);
  const [t] = terms;
  expect(t.options.disableStdin).toBe(true);
  expect(t.options.scrollback).toBe(0);
  // No data or binary handler is registered at all: there is nothing to forward
  expect(t.handlers.data).toBeUndefined();
  expect(t.handlers.binary).toBeUndefined();
  act(() => s.fire('preview:open', { sessionId: A, state: 'idle', note: null, cols: 80, rows: 24, controlsBy: null, held: false, hostConnected: true }));
  fireEvent.keyDown(screen.getByTestId('tile-screen'), { key: 'a' });
  fireEvent.paste(screen.getByTestId('tile-screen'));
  expect(new Set(s.emitted.map(([e]) => e))).toEqual(new Set(['preview:watch']));
  expect(screen.getByTestId('tile-screen')).toHaveAttribute('aria-hidden', 'true');
  expect(screen.getByTestId('tile-screen').className).toContain('pointer-events-none');
  expect(screen.getByTestId('my-terminals-footnote')).toHaveTextContent('you cannot type here');
});

it('a tile opens the terminal\'s own page, where the keyboard can be taken', async () => {
  await open([terminal()]);
  expect(tile(A)).toHaveAttribute('href', `/live-terminal/${SRV}/${A}`);
  expect(tile(A)).toHaveAccessibleName('Open cc\'s terminal in #general: Idle');
  fireEvent.click(tile(A));
  expect(await screen.findByTestId('one-terminal')).toBeInTheDocument();
  // Leaving the page ends its socket and its screens
  expect(sockets[0].connected).toBe(false);
  expect(terms[0].disposed).toBe(true);
});

it('a screen that is no longer the person\'s says so and the list is read again; one that is not running says that', async () => {
  const s = await open([terminal(), terminal({ sessionId: B, profile: 'oc' })]);
  get.mockClear();
  act(() => {
    s.fire('preview:gone', { sessionId: A, reason: 'access_changed' });
    s.fire('preview:gone', { sessionId: B, reason: 'not_running' });
  });
  expect(within(tile(A)).getByTestId('tile-noscreen')).toHaveTextContent('This terminal is no longer yours to see.');
  expect(within(tile(B)).getByTestId('tile-noscreen')).toHaveTextContent('the terminal is not running right now');
  await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
});

it('a box that is not connected, or needs its update, gets a tile with the reason and no screen is asked for', async () => {
  const s = await open([terminal({ hostConnected: false }), terminal({ sessionId: B, profile: 'oc' })]);
  expect(within(tile(A)).getByTestId('tile-state')).toHaveTextContent('Not connected');
  expect(sent(s, 'preview:watch')).toEqual([{ sessionIds: [B] }]);
  expect(terms).toHaveLength(1);
});

it('when the connection for the screens ends the tiles stay, the reason is said, and one press shows the screens again', async () => {
  const s = await open([terminal()]);
  act(() => s.fire('live:exit', { reason: 'viewer_stalled' }));
  expect(await screen.findByTestId('my-terminals-ended')).toHaveTextContent('This page stopped reading the screens');
  expect(screen.getAllByTestId('terminal-tile')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'Show the screens again' }));
  await waitFor(() => expect(sockets).toHaveLength(2));
  await waitFor(() => expect(sockets[1].connected).toBe(true));
  act(() => sockets[1].fire('preview:ready', { max: 24 }));
  expect(sent(sockets[1], 'preview:watch')).toEqual([{ sessionIds: [A] }]);
  expect(screen.queryByTestId('my-terminals-ended')).toBeNull();
});

it('asks for the screens again when the list changes', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const s = await open([terminal()]);
  get.mockResolvedValue({ terminals: [terminal(), terminal({ sessionId: B, profile: 'oc' })] });
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  await waitFor(() => expect(screen.getAllByTestId('terminal-tile')).toHaveLength(2));
  await waitFor(() => expect(sent(s, 'preview:watch')).toEqual([{ sessionIds: [A] }, { sessionIds: [A, B] }]));
});

it('a list that empties and fills again gets its screens: the new socket asks on its own ready', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const first = await open([terminal()]);
  expect(sent(first, 'preview:watch')).toEqual([{ sessionIds: [A] }]);
  // The last terminal ended: the tiles go, and so does the socket
  get.mockResolvedValue({ terminals: [] });
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(await screen.findByTestId('my-terminals-empty')).toBeInTheDocument();
  expect(first.connected).toBe(false);
  // One starts again: a new socket, which must ask for it although the page never left its "connected" state
  get.mockResolvedValue({ terminals: [terminal()] });
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  await waitFor(() => expect(sockets).toHaveLength(2));
  await waitFor(() => expect(sockets[1].connected).toBe(true));
  expect(sent(sockets[1], 'preview:watch')).toEqual([]);
  act(() => sockets[1].fire('preview:ready', { max: 24 }));
  expect(sent(sockets[1], 'preview:watch')).toEqual([{ sessionIds: [A] }]);
  act(() => sockets[1].fire('preview:open', { sessionId: A, state: 'idle', note: null, cols: 80, rows: 24, controlsBy: null, held: false, hostConnected: true }));
  expect(within(tile(A)).queryByTestId('tile-noscreen')).toBeNull();
});

it('rules: a screen is only ever shrunk to its tile, and a tile\'s words follow the state', () => {
  expect(previewScale(400, 800)).toBe(0.5);
  expect(previewScale(1000, 800)).toBe(1);
  expect(previewScale(0, 800)).toBe(1);
  expect(tileStatus(terminal({ needsUpdate: true })).label).toBe('Needs an update');
  expect(tileStatus(terminal({ state: 'idle', note: 'channel_refused' })).detail).toContain('Chat messages are not reaching this agent');
  expect(tileStatus(terminal({ state: 'working' }))).toEqual({ label: 'Working', detail: null });
  // A harness whose messages the box's host hands over has no Claude Code Channel: its tile must not name one
  const host = tileStatus(terminal({ harness: 'opencode', delivery: 'host', note: 'channel_refused' })).detail!;
  expect(host).toContain('its program did not take the message Agora handed to it');
  expect(host).not.toContain('Claude Code');
  expect(tileStatus(terminal({ delivery: 'host', note: 'channel_unavailable' })).detail).toContain('Its box is not connected to Agora');
  expect(tileStatus(terminal({ delivery: 'mcp', note: 'channel_unavailable' })).detail).toContain('Claude Code Channel');
  // A note with no words of its own for host delivery reads the same for both
  expect(tileStatus(terminal({ delivery: 'host', note: 'wake_limit' })).detail).toBe(tileStatus(terminal({ note: 'wake_limit' })).detail);
});
