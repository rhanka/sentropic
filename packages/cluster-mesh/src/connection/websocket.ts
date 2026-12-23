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
