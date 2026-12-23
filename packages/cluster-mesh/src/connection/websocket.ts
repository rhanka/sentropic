import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

// WebSocket connections behind the upgrade bridge of the mesh: few of them wait for their admission, what is written to a
// slow device is bounded, and closing takes a bounded time. It knows no protocol above it. The behaviour is the one that
// Remote needs too (`packages/remote/src/server/mesh-{transport,upgrade}.ts`), which keeps its own copy for now.

/** The part of a peer of `ws` that is used here. */
export interface WebSocketPeer {
  readonly readyState: number;
  readonly OPEN: number;
  readonly CLOSED: number;
  readonly bufferedAmount: number;
  send(data: string | Uint8Array, options: { readonly binary: boolean }, done: (error?: Error) => void): void;
  ping(): void;
  close(code: number, reason?: string): void;
  terminate(): void;
  on(event: 'message', listener: (data: Buffer, binary: boolean) => void): unknown;
  on(event: 'pong' | 'close', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

/** The class `WebSocketServer` of `ws` 8, given by the host: this package does not install it. */
export type WebSocketServerClass = new (options: {
  readonly noServer: true; readonly perMessageDeflate: false; readonly maxPayload: number;
}) => {
  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer, done: (peer: never) => void): void;
  close(): void;
};

/** Calls `run` once, after `ms`, unless what it returns is called before. */
export type After = (ms: number, run: () => void) => () => void;

/** The timers of Node. They never keep the program alive. */
export const after: After = (ms, run) => {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => { clearTimeout(timer); };
};

export interface WebSocketConnection {
  /** The address of the page, as the browser says it. Any other program can say anything. */
  readonly origin: string | undefined;
  /** True as soon as one side closes: what still arrives is not told any more. */
  readonly closed: boolean;
  /** False when it is refused: the peer has gone, or too much waits for it already, and then the connection is closed. */
  write(data: string | Uint8Array): boolean;
  /** Settles once what was written has left. After a write that failed, it fails each time, with the first failure. */
  flush(): Promise<void>;
  close(code: number, reason?: string): void;
}

export interface WebSocketListener {
  message(data: Uint8Array, binary: boolean): void;
  /** Once, when nothing can arrive any more. */
  closed(): void;
}

export interface WebSocketEndpointOptions {
  readonly WebSocketServer: WebSocketServerClass;
  readonly maxPayloadBytes: number;
  /** Beyond it, waiting towards one peer, that peer is closed with `full` instead of filling the memory. */
  readonly maxBufferedBytes: number;
  readonly full: { readonly code: number; readonly reason: string };
  /** Connections that are not admitted yet, for everybody together. */
  readonly maxWaiting: number;
  /** A peer that says nothing during this time, not even the answer to a ping, is dead. */
  readonly silenceMs: number;
  /** For a peer that does not answer the closing. */
  readonly closeMs?: number;
  readonly after?: After;
  /** Reads the headers, and starts nothing. */
  readonly admit: (request: IncomingMessage) => boolean;
  /** `settled` gives back the place among those that wait. */
  readonly accept: (connection: WebSocketConnection, settled: () => void) => WebSocketListener;
}

export interface WebSocketEndpoint {
  handle(request: IncomingMessage, socket: Duplex, head: Buffer): void;
  measures(): { readonly connections: number; readonly waiting: number; readonly bufferedBytes: number };
  /** Refuses new connections, closes the others, and settles when all have gone. */
  close(code: number, reason?: string): Promise<void>;
}

const one = (value: string | string[] | undefined): string | undefined => (typeof value === 'string' ? value : undefined);

function isUpgrade({ method, headers }: IncomingMessage): boolean {
  return method === 'GET'
    && (one(headers.connection) ?? '').toLowerCase().split(',').some((token) => token.trim() === 'upgrade')
    && (one(headers.upgrade) ?? '').toLowerCase() === 'websocket' && Boolean(one(headers['sec-websocket-key']));
}

function refuse(socket: Duplex, status: '400 Bad Request' | '503 Service Unavailable'): void {
  socket.once('error', () => undefined); // a peer that leaves meanwhile
  if (!socket.destroyed) socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

export function createWebSocketEndpoint(options: WebSocketEndpointOptions): WebSocketEndpoint {
  const later = options.after ?? after;
  const server = new options.WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: options.maxPayloadBytes });
  const peers = new Map<WebSocketPeer, { end(code: number, reason?: string): Promise<void> }>();
  let waiting = 0;
  let closing: Promise<void> | undefined;

  function wire(peer: WebSocketPeer, origin: string | undefined, settled: () => void): void {
    let closed = false;
    let alive = true;
    let failure: Error | undefined;
    const inflight = new Set<Promise<void>>();
    let gone = (): void => undefined;
    const left = new Promise<void>((resolve) => { gone = resolve; });

    const connection: WebSocketConnection = {
      origin,
      get closed() { return closed; },
      write(data) {
        if (closed || peer.readyState !== peer.OPEN) return false;
        const size = typeof data === 'string' ? Buffer.byteLength(data) : data.byteLength;
        if (peer.bufferedAmount + size > options.maxBufferedBytes) { connection.close(options.full.code, options.full.reason); return false; }
        const written = new Promise<void>((resolve) => {
          const done = (error?: Error): void => { if (error) failure ??= error; resolve(); };
          // An exception never reaches the callback.
          try { peer.send(data, { binary: typeof data !== 'string' }, done); } catch (error) { done(error instanceof Error ? error : new Error('write')); }
        }).finally(() => { inflight.delete(written); });
        inflight.add(written);
        return true;
      },
      async flush() {
        await Promise.all([...inflight]);
        if (failure) throw failure;
      },
      close(code, reason) {
        if (closed) return;
        closed = true;
        peer.close(code, reason);
        cancel();
        cancel = later(options.closeMs ?? 2_000, () => peer.terminate());
      },
    };
    const beat = (): void => {
      if (!alive) { peer.terminate(); return; }
      alive = false;
      peer.ping();
      cancel = later(options.silenceMs / 2, beat);
    };
    let cancel = later(options.silenceMs / 2, beat);
    const listener = options.accept(connection, settled);

    peers.set(peer, { end: (code, reason) => { connection.close(code, reason); return left; } });
    peer.on('pong', () => { alive = true; });
    peer.on('message', (data, binary) => { alive = true; if (!closed) listener.message(data, binary); });
    peer.on('error', () => undefined); // `close` follows
    peer.on('close', () => { closed = true; cancel(); peers.delete(peer); settled(); listener.closed(); gone(); });
  }

  return {
    handle(request, socket, head) {
      if (closing) { refuse(socket, '503 Service Unavailable'); return; }
      if (!isUpgrade(request) || !options.admit(request)) { refuse(socket, '400 Bad Request'); return; }
      if (waiting >= options.maxWaiting) { refuse(socket, '503 Service Unavailable'); return; }
      waiting += 1;
      let held = true; let upgraded = false;
      const settled = (): void => { if (held) { held = false; waiting -= 1; } };
      socket.once('close', settled);
      try {
        server.handleUpgrade(request, socket, head, (peer) => { upgraded = true; wire(peer, one(request.headers.origin), settled); });
      } catch { // for this socket only: the host may listen to `upgrade` without a net
        settled();
        if (upgraded) socket.destroy(); else refuse(socket, '400 Bad Request');
      }
    },
    measures() {
      let bufferedBytes = 0;
      for (const peer of peers.keys()) bufferedBytes += peer.bufferedAmount;
      return { connections: peers.size, waiting, bufferedBytes };
    },
    close(code, reason) {
      closing ??= Promise.all([...peers.values()].map(({ end }) => end(code, reason))).then(() => { server.close(); });
      return closing;
    },
  };
}
