/* eslint-disable @typescript-eslint/no-explicit-any -- the fakes stand in for xterm and Socket.IO */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { api, ApiError } from '../../../lib/api';
import type { LiveInfo } from './liveRules';

const { terms, sockets, layout, FakeTerm, FakeFit, FakeSocket } = vi.hoisted(() => {
  const terms: any[] = [];
  /**
   * A model of the page's layout, off unless a test turns it on (jsdom lays nothing out). The frame is
   * the space the page gives the terminal. An `inline-block` element takes its size from the terminal
   * inside it; any other is given the frame's size. `observers` are the page's ResizeObservers.
   */
  const layout = { on: false, frame: { w: 1000, h: 600 }, cell: { w: 8, h: 17 }, observers: [] as Array<{ cb: () => void; els: Element[] }>, depth: 0 };
  const sizedByContent = (el: Element | null) => !!el && el.classList.contains('inline-block');
  class FakeTerm {
    cols = 120; rows = 32; options: any; el: Element | null = null;
    written: Uint8Array[] = []; addons: unknown[] = []; disposed = false; focused = false; resized: Array<[number, number]> = [];
    handlers: Record<string, (...a: any[]) => void> = {};
    constructor(options: any) { this.options = options; terms.push(this); }
    loadAddon(a: any) { this.addons.push(a); a.activate?.(this); }
    open(el: Element) { this.el = el; }
    focus() { this.focused = true; }
    write(d: Uint8Array) { this.written.push(d); }
    resize(c: number, r: number) {
      this.cols = c; this.rows = r; this.resized.push([c, r]);
      // An element sized by its content changes size with the terminal, and its observers hear of it
      if (!layout.on || !sizedByContent(this.el) || layout.depth > 300) return;
      layout.depth++;
      for (const o of layout.observers) if (o.els.includes(this.el!)) o.cb();
      layout.depth--;
    }
    dispose() { this.disposed = true; }
    onData(cb: any) { this.handlers.data = cb; }
    onBinary(cb: any) { this.handlers.binary = cb; }
    onTitleChange(cb: any) { this.handlers.title = cb; }
  }
  /** What @xterm/addon-fit 0.11.0 does: measure the terminal's parent, take a scrollbar's 14px off, floor to cells */
  class FakeFit {
    term: any = null;
    activate(t: any) { this.term = t; }
    fit() {
      const t = this.term;
      if (!layout.on || !t?.el) return;
      const own = sizedByContent(t.el);
      const w = own ? t.cols * layout.cell.w : layout.frame.w, h = own ? t.rows * layout.cell.h : layout.frame.h;
      const cols = Math.max(2, Math.floor((w - 14) / layout.cell.w)), rows = Math.max(1, Math.floor(h / layout.cell.h));
      if (cols !== t.cols || rows !== t.rows) t.resize(cols, rows);
    }
  }
  class FakeSocket {
    connected = false; sessionId: string; emitted: Array<[string, unknown]> = []; handlers: Record<string, (...a: any[]) => void> = {};
    constructor(sessionId: string) { this.sessionId = sessionId; }
    on(e: string, cb: (...a: any[]) => void) { this.handlers[e] = cb; return this; }
    emit(e: string, p?: unknown) { this.emitted.push([e, p]); return this; }
    connect() { queueMicrotask(() => { this.connected = true; this.handlers.connect?.(); }); }
    disconnect() { this.connected = false; }
    fire(e: string, ...a: any[]) { this.handlers[e]?.(...a); }
  }
  return { terms, sockets: [] as FakeSocket[], layout, FakeTerm, FakeFit, FakeSocket };
});
vi.mock('@xterm/xterm', () => ({ Terminal: FakeTerm }));
vi.mock('@xterm/addon-fit', () => ({ FitAddon: FakeFit }));
vi.mock('../../../lib/socketFactory', () => ({ createLiveSocket: (id: string) => { const s = new FakeSocket(id); sockets.push(s); return s; } }));

import { LiveTerminalPage } from './LiveTerminalPage';

const S = 'S'.repeat(26), SID = 'L'.repeat(26);
const info = (over: Partial<LiveInfo> = {}): LiveInfo => ({
  sessionId: SID, profile: 'cc', channelId: 'C'.repeat(26), channelName: 'general', role: 'owner', canType: true, state: 'idle', note: null,
  controlsBy: null, held: false, hostConnected: true, needsUpdate: false, tokensMeasured: false, wakesUsed: 0, ...over,
});
const ready = (over: object = {}) => ({ role: 'owner', state: 'idle', note: null, cols: 100, rows: 30, controlsBy: null, held: false, ...over });
const renderPage = () => render(
  <MemoryRouter initialEntries={[`/live-terminal/${S}/${SID}`]}><Routes><Route path="/live-terminal/:serverId/:sessionId" element={<LiveTerminalPage />} /></Routes></MemoryRouter>);
const connect = async (over: object = {}) => {
  renderPage();
  await waitFor(() => expect(sockets).toHaveLength(1));
  await waitFor(() => expect(sockets[0].connected).toBe(true));
  act(() => sockets[0].fire('live:ready', ready(over)));
  return sockets[0];
};
/** The owner presses a key: a gesture, then the terminal widget's data */
const type = (term: any, data: string) => { fireEvent.keyDown(screen.getByTestId('live-terminal-container'), { key: 'a' }); term.handlers.data(data); };
const sent = (s: any, event: string) => s.emitted.filter(([e]: [string]) => e === event).map(([, p]: [string, unknown]) => p);

let get: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  terms.length = 0; sockets.length = 0;
  layout.on = false; layout.frame = { w: 1000, h: 600 }; layout.observers.length = 0; layout.depth = 0;
  vi.stubGlobal('ResizeObserver', class {
    entry: { cb: () => void; els: Element[] };
    constructor(cb: () => void) { this.entry = { cb, els: [] }; layout.observers.push(this.entry); }
    observe(el: Element) { this.entry.els.push(el); }
    unobserve() {}
    disconnect() { this.entry.els.length = 0; }
  });
  get = vi.spyOn(api, 'get').mockResolvedValue(info());
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('says in its own chrome that this is the agent\'s terminal, not the owner\'s shell', async () => {
  await connect();
  expect(get).toHaveBeenCalledWith(`/servers/${S}/live-terminals/${SID}`);
  expect(screen.getByTestId('live-agent-badge')).toHaveTextContent("cc's terminal");
  expect(screen.getByTestId('live-terminal-title')).toHaveTextContent("The agent's own terminal, not your shell");
  expect(screen.getByTestId('live-state')).toHaveTextContent('Idle');
  expect(screen.getByTestId('live-footnote')).toHaveTextContent('Token use is not measured in live terminal mode');
  expect(sockets[0].sessionId).toBe(SID);
});

it('explains a refusal without saying whether the session exists', async () => {
  get.mockRejectedValue(new ApiError(404, 'not_found'));
  renderPage();
  expect(await screen.findByTestId('live-blocked')).toHaveTextContent('Only the server owner and people who can direct agents');
  expect(sockets).toHaveLength(0);
});

it('a box that needs its update and a box that is not connected are not connected to', async () => {
  get.mockResolvedValue(info({ needsUpdate: true }));
  renderPage();
  expect(await screen.findByTestId('live-blocked')).toHaveTextContent('needs its update first');
  cleanup();
  get.mockResolvedValue(info({ hostConnected: false }));
  renderPage();
  expect(await screen.findByTestId('live-blocked')).toHaveTextContent('not connected');
  expect(sockets).toHaveLength(0);
});

it('draws the replay first, then live output, at the size the server names', async () => {
  const s = await connect({ cols: 90, rows: 28 });
  act(() => { s.fire('live:replay', new Uint8Array([104, 105])); s.fire('live:output', new Uint8Array([33])); });
  expect(terms[0].resized[0]).toEqual([90, 28]);
  expect(terms[0].written.map((b: Uint8Array) => Buffer.from(b).toString())).toEqual(['hi', '!']);
  act(() => s.fire('live:size', { cols: 80, rows: 24 }));
  expect(terms[0].resized[1]).toEqual([80, 24]);
});

it('shows the states the box reports, and what a startup prompt or a dialog needs', async () => {
  const s = await connect();
  act(() => s.fire('live:state', { state: 'waiting', note: 'no_signal' }));
  expect(screen.getByTestId('live-state')).toHaveTextContent('Waiting on you');
  expect(screen.getByTestId('live-note')).toHaveTextContent('probably showing a startup prompt');
  act(() => s.fire('live:state', { state: 'working', note: null }));
  expect(screen.getByTestId('live-state')).toHaveTextContent('Working');
  expect(screen.queryByTestId('live-note')).toBeNull();
  act(() => s.fire('live:state', { state: 'idle', note: 'channel_unavailable' }));
  expect(screen.getByTestId('live-note')).toHaveTextContent('chat messages cannot reach it');
  expect(screen.getByTestId('live-note')).toHaveTextContent('not typed into this terminal');
  // The CLI runs but did not accept the Channel: said plainly, with what to do
  act(() => s.fire('live:state', { state: 'idle', note: 'channel_refused' }));
  expect(screen.getByTestId('live-note')).toHaveTextContent('Chat messages are not reaching this agent');
  expect(screen.getByTestId('live-note')).toHaveTextContent('type /exit');
});

it('sends nothing before the owner has confirmed, whatever is typed', async () => {
  const s = await connect();
  type(terms[0], 'ls\r');
  expect(sent(s, 'live:input')).toEqual([]);
  expect(sent(s, 'live:take')).toEqual([]);
});

it('the owner takes the keyboard only after reading that the agent sees whatever is typed', async () => {
  const s = await connect();
  fireEvent.click(screen.getByTestId('live-take'));
  const dialog = screen.getByTestId('live-confirm');
  expect(dialog).toHaveTextContent("This is cc's terminal, not your own shell");
  expect(dialog).toHaveTextContent('Whatever you type here, the agent sees it');
  expect(dialog).toHaveTextContent('chat messages to cc are held');
  expect(sent(s, 'live:take')).toEqual([]);
  fireEvent.click(screen.getByTestId('live-confirm-take'));
  expect(sent(s, 'live:take')).toEqual([{ ack: true }]);
  // Still not typing until the server confirms
  type(terms[0], 'x');
  expect(sent(s, 'live:input')).toEqual([]);
  act(() => s.fire('live:taken'));
  expect(terms[0].focused).toBe(true);
  type(terms[0], 'ls\r');
  expect(sent(s, 'live:input')).toEqual(['ls\r']);
});

it('drops the widget\'s automatic answers to queries the screen printed; only gestures become input', async () => {
  const s = await connect();
  act(() => s.fire('live:taken'));
  // No browser event of the owner's: this is a reply to a query
  terms[0].handlers.data('\x1b[?1;2c');
  expect(sent(s, 'live:input')).toEqual([]);
  expect(sent(s, 'live:reply')).toEqual([]);
  type(terms[0], 'y');
  expect(sent(s, 'live:input')).toEqual(['y']);
});

it('shows the owner that they have the controls while messages are held, and a limit hold as its own thing', async () => {
  const s = await connect();
  act(() => s.fire('live:taken'));
  act(() => s.fire('live:controls', { by: 'eryk', held: true, reason: 'controls' }));
  expect(screen.getByTestId('live-controls')).toHaveTextContent('You have the controls');
  expect(screen.getByTestId('live-controls')).toHaveTextContent('held while you type');
  act(() => s.fire('live:controls', { by: null, held: false, reason: null }));
  expect(screen.queryByTestId('live-controls')).toBeNull();
  act(() => s.fire('live:controls', { by: null, held: true, reason: 'wake_limit' }));
  expect(screen.getByTestId('live-limit')).toHaveTextContent('wake limit');
});

it('a watcher has no way to type, resize or take the keyboard, and the page says so', async () => {
  const s = await connect({ role: 'watcher' });
  expect(screen.getByTestId('live-readonly')).toHaveTextContent('Only the server owner can type here');
  expect(screen.queryByTestId('live-take')).toBeNull();
  type(terms[0], 'rm -rf /\r');
  // Even if the widget produced data, nothing is emitted by a watcher's page
  act(() => s.fire('live:taken'));
  expect(sent(s, 'live:take')).toEqual([]);
  expect(sent(s, 'live:resize')).toEqual([]);
});

it('never writes the clipboard, changes the title, follows links or answers window queries', async () => {
  await connect();
  const t = terms[0];
  expect(t.addons).toHaveLength(1); // the fit addon only: no clipboard, no web-links addon
  expect(t.options.windowOptions).toEqual({});
  expect(t.options.allowProposedApi).toBe(false);
  document.title = 'Agora';
  t.handlers.title('evil title');
  expect(document.title).toBe('Agora');
  expect(t.options.linkHandler.activate({}, 'https://evil.example')).toBeUndefined();
  expect(t.options.linkHandler.allowNonHttpProtocols).toBe(false);
});

it('tells the person why they were disconnected, and the box\'s end of it', async () => {
  const s = await connect();
  act(() => s.fire('live:exit', { reason: 'session_ended' }));
  expect(await screen.findByTestId('live-ended')).toHaveTextContent('The session ended');
  expect(terms[0].disposed).toBe(true);
  cleanup();
  sockets.length = 0; terms.length = 0;
  renderPage();
  await waitFor(() => expect(sockets).toHaveLength(1));
  act(() => sockets[0].fire('connect_error', new Error('forbidden')));
  expect(await screen.findByTestId('live-ended')).toHaveTextContent('may watch');
});

it('keeps one visible warning while typing, and passes on no mouse or focus reports', async () => {
  const s = await connect();
  expect(screen.queryByTestId('live-typing-warning')).toBeNull();
  act(() => s.fire('live:taken'));
  expect(screen.getByTestId('live-typing-warning')).toHaveTextContent('The agent sees everything typed here. Never type a password, token or login code.');
  for (const report of ['[<0;10;5M', '[M !!', '[I', '[O']) type(terms[0], report);
  expect(sent(s, 'live:input')).toEqual([]);
  type(terms[0], '[A');
  expect(sent(s, 'live:input')).toEqual(['[A']);
});

it('a mouse click, a pointer or a touch is not typing: only keys, composition and paste open the gate, and a binary mouse report is dropped', async () => {
  const s = await connect();
  act(() => s.fire('live:taken'));
  const box = screen.getByTestId('live-terminal-container');
  for (const ev of ['mousedown', 'pointerdown', 'touchstart', 'wheel']) {
    fireEvent(box, new Event(ev, { bubbles: true }));
    terms[0].handlers.data('x');
  }
  expect(sent(s, 'live:input')).toEqual([]);
  fireEvent.keyDown(box, { key: 'a' });
  terms[0].handlers.binary('[M !!');
  expect(sent(s, 'live:input')).toEqual([]);
  terms[0].handlers.data('y');
  expect(sent(s, 'live:input')).toEqual(['y']);
});

/** The page's frame changed size (a window resize, the phone keyboard): its observers hear of it */
const resizeFrame = (w: number, h: number) => {
  layout.frame = { w, h };
  const frame = screen.getByTestId('live-viewport');
  act(() => { for (const o of layout.observers) if (o.els.includes(frame)) o.cb(); });
};

it('taking the keyboard fits the screen to the page, once, and never to its own size', async () => {
  layout.on = true;
  const s = await connect({ cols: 100, rows: 30 });
  const box = screen.getByTestId('live-terminal-container');
  // Watching: the container follows the terminal (the letterbox), and the page does not pin its height
  expect(box).toHaveClass('inline-block');
  expect(screen.getByTestId('live-terminal-page')).toHaveClass('min-h-dvh');
  act(() => s.fire('live:taken'));
  // Typing: the container is sized by the page, so a fit cannot feed on its own result
  expect(box).not.toHaveClass('inline-block');
  expect(screen.getByTestId('live-terminal-page')).toHaveClass('h-dvh');
  // (1000 - 14) / 8 columns and 600 / 17 rows: the frame's size, told to the box exactly once
  expect([terms[0].cols, terms[0].rows]).toEqual([123, 35]);
  expect(sent(s, 'live:resize')).toEqual([{ cols: 123, rows: 35 }]);
  // The observer watches the page's frame, not the terminal's container
  const watched = layout.observers.flatMap(o => o.els);
  expect(watched).toContain(screen.getByTestId('live-viewport'));
  expect(watched).not.toContain(box);
});

it('a window that changes size while typing resizes the screen, and tells the box only when cells changed', async () => {
  layout.on = true;
  const s = await connect();
  act(() => s.fire('live:taken'));
  resizeFrame(500, 340);
  expect(sent(s, 'live:resize')).toEqual([{ cols: 123, rows: 35 }, { cols: 60, rows: 20 }]);
  // A few pixels that change no cell: nothing is sent
  resizeFrame(501, 345);
  expect(sent(s, 'live:resize')).toHaveLength(2);
});

it('the screen of a watcher stays letterboxed at the size the owner set, whatever the window does', async () => {
  layout.on = true;
  const s = await connect({ role: 'watcher', cols: 100, rows: 30 });
  act(() => s.fire('live:taken'));
  resizeFrame(300, 200);
  expect(screen.getByTestId('live-terminal-container')).toHaveClass('inline-block');
  expect([terms[0].cols, terms[0].rows]).toEqual([100, 30]);
  expect(sent(s, 'live:resize')).toEqual([]);
  expect(screen.queryByTestId('live-typing-warning')).toBeNull();
});

