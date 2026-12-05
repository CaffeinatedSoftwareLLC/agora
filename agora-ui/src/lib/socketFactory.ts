import { io, type Socket } from 'socket.io-client';

// Same-origin: the handshake carries the httpOnly session cookie, which the gateway
// reads in place of a token.
export function createSocket(): Socket {
  return io('/', {
    transports: ['websocket'],
    withCredentials: true,
    autoConnect: false,
  });
}

// The terminal's own connection (docs/box-terminal.md): the same cookie, plus a single-use ticket
// that names the box. Its own socket, so nothing the chat socket hears reaches the terminal page
// and nothing the terminal says reaches a chat room.
export function createShellSocket(ticket: string): Socket {
  return io('/', {
    transports: ['websocket'],
    withCredentials: true,
    autoConnect: false,
    reconnection: false,
    forceNew: true,
    auth: { type: 'shell', ticket },
  });
}

// The live terminal's own connection (docs/planning/live-terminals.md): the same cookie, plus the
// session to watch. The hub decides from the cookie whether this person may watch, and whether
// they may type. Its own socket, like the shell's.
// The "my terminals" page's one connection: read-only screens of several of the person's own live
// terminals. It names no session here; the page asks for the ones it shows (`preview:watch`), and
// the hub checks each one. It can send no input: the hub has no handler for any on this socket.
export function createLivePreviewSocket(): Socket {
  return io('/', {
    transports: ['websocket'],
    withCredentials: true,
    autoConnect: false,
    reconnection: false,
    forceNew: true,
    auth: { type: 'live-view-many' },
  });
}

export function createLiveSocket(sessionId: string): Socket {
  return io('/', {
    transports: ['websocket'],
    withCredentials: true,
    autoConnect: false,
    reconnection: false,
    forceNew: true,
    auth: { type: 'live-view', sessionId },
  });
}
