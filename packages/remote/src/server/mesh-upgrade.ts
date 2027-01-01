import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrowserFrame, BrowserRecord, BrokerSocket } from '../broker/protocol.ts';
import { remoteMounts } from '../ports/remote.ts';
import { LinkSequence, TRUNK_RECORD_MAX_BYTES } from './jcs-wire.ts';
import { createBrowserTransport, createTrunkTransport, type MeshTransportOptions, type MeshTransportPeer } from './mesh-transport.ts';
import type { BrowserConnection, BrowserUpgrade, PrepareBrowserUpgrade } from './remote.ts';
import type { TrunkTransport, UpgradeSocket } from './trunk-v1.ts';

// WebSocket and trunk upgrades carried THROUGH the Cluster Mesh (RC2). The
// mesh owns the listener and routes `upgrade` events by public path; this
// module owns the protocol on the handed-over socket and keeps the same
// admission, sequencing, backpressure accounting and disconnect propagation
// the dedicated listener performs on its own port.

export const browserUpgradePath = '/ws/v1' as const;
export const trunkUpgradePath = remoteMounts.trunk;
export const maxPayloadBytes = 32_772;
export const defaultMaxBufferedBytes = 4 * 1024 * 1024;
const closeTimeoutMs = 2_000;

/** One upgrade as the mesh resolved it; the shapes mirror the mesh contract. */
export interface RemoteMeshUpgradeRequest {
  readonly url: string;
  readonly method: string;
  readonly path: string;
  readonly route: string;
  readonly headers: Readonly<Record<string, string | readonly string[] | undefined>>;
}

/** The Node upgrade triple the mesh hands over; the namespace owns it. */
export interface RemoteMeshUpgradeSocket {
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  /** Aborts when the owning generation drains. */
  readonly signal?: AbortSignal;
  /** `false` once the host stopped accepting upgrades. */
  readonly accepting?: () => boolean;
}

export interface RemoteMeshUpgradeSurface {
  readonly paths: readonly string[];
  /** Optional synchronous pre-auth check (never completes a handshake or dials). */
  preflight?(request: RemoteMeshUpgradeRequest, socket: RemoteMeshUpgradeSocket): boolean;
  handle(request: RemoteMeshUpgradeRequest, socket: RemoteMeshUpgradeSocket): void | Promise<void>;
}

export type BrowserSocket = BrokerSocket<BrowserFrame>;

export type MeshTrunkDial = (
  request: Request,
  transport: UpgradeSocket,
) => TrunkTransport | undefined;

export interface RemoteMeshUpgradeOptions {
  readonly drain?: AbortSignal;
  readonly origin: string;
  readonly pending?: () => boolean;
  readonly sessionUnverified?: (request: Request) => Promise<boolean>;
  readonly cookieName: string;
  readonly audit: BrokerAudit;
  readonly trunk: { readonly dial: MeshTrunkDial };
  /** Hard cap: beyond it the peer is closed instead of buffering without bound. */
  readonly maxBufferedBytes?: number;
  readonly maxPayload?: number;
  readonly preAuthSockets?: number;
  readonly maxEarlyBrowserMessages?: number;
}

export interface RemoteMeshUpgrade {
  /** Adapter handed to `createRemoteServer({ browser: … })`. */
  readonly browserPort: { install(path: typeof browserUpgradePath, upgrade: BrowserUpgrade, prepare?: PrepareBrowserUpgrade): void };
  /** The namespace upgrade surface the mesh bridge routes to. */
  readonly upgrade: RemoteMeshUpgradeSurface;
  /** Bytes accepted by the transports and not yet flushed, across live peers. */
  bufferedBytes(): number;
  /** Closes the live browser peers only; the trunk and later admissions stay. */
  closeBrowsers(code?: number): void;
  close(code?: number): Promise<void>;
}

function cookieCount(cookie: string | undefined, name: string): number {
  if (!cookie) return 0;
  return cookie.split(';').map((part) => part.trim())
    .filter((part) => part.split('=', 1)[0] === name).length;
}

function headerValue(headers: IncomingMessage['headers'], name: string): string | undefined {
  const value = headers[name];
  return typeof value === 'string' ? value : undefined;
}

function isUpgradeRequest(method: string, headers: IncomingMessage['headers']): boolean {
  const tokens = (headerValue(headers, 'connection') ?? '').toLowerCase().split(',').map((token) => token.trim());
  return method === 'GET' && tokens.includes('upgrade') &&
    (headerValue(headers, 'upgrade') ?? '').toLowerCase() === 'websocket' &&
    Boolean(headerValue(headers, 'sec-websocket-key'));
}

function requestFromUpgrade(request: IncomingMessage, signal?: AbortSignal): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return new Request('http://' + (request.headers.host ?? '127.0.0.1') + (request.url ?? '/'), {
    method: request.method,
    signal, headers,
  });
}

function rawToBytes(data: RawData): Uint8Array {
  if (Buffer.isBuffer(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data));
  return new Uint8Array(data);
}

function closeSocket(peer: WebSocket, code: number): void {
  if (peer.readyState === peer.CLOSED || peer.readyState === peer.CLOSING) return;
  if (peer.readyState === peer.CONNECTING) {
    peer.once('open', () => { peer.close(code); });
    return;
  }
  peer.close(code);
}

function closeServer(server: WebSocketServer): Promise<void> {
  return new Promise<void>((resolve) => { server.close(() => { resolve(); }); });
}

function rejectUpgrade(socket: Duplex, status: string): void {
  if (socket.destroyed) return;
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

export function createRemoteMeshUpgrade(options: RemoteMeshUpgradeOptions): RemoteMeshUpgrade {
  const maxBufferedBytes = options.maxBufferedBytes ?? defaultMaxBufferedBytes;
  const preAuthSockets = options.preAuthSockets ?? 64;
  const maxEarlyBrowserMessages = options.maxEarlyBrowserMessages ?? 16;
  const browserServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: options.maxPayload ?? maxPayloadBytes });
  const trunkServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: options.maxPayload ?? maxPayloadBytes });
  const peers = new Set<WebSocket>();
  const browserPeers = new Set<WebSocket>();
  // Browser admissions still in flight: close() drains this set before it
  // resolves, so a late admission is disconnected first (M1, round 2).
  const admissions = new Set<Promise<void>>();
  let browserUpgrade: BrowserUpgrade | undefined;
  let prepareBrowser: PrepareBrowserUpgrade | undefined;
  let accepting = !options.drain?.aborted;
  options.drain?.addEventListener('abort', () => { accepting = false; }, { once: true });
  let preAuth = 0;
  let closing: Promise<void> | undefined;

  function track(peer: WebSocket, isBrowser = false): void {
    peers.add(peer);
    if (isBrowser) browserPeers.add(peer);
    peer.on('close', () => {
      peers.delete(peer);
      if (isBrowser) browserPeers.delete(peer);
    });
    peer.on('error', () => { options.audit.record('protocol-error'); });
  }

  // Backpressure, refusal and write-failure reporting belong to the transport
  // adapters, so the broker and the trunk see the same contract here as on the
  // dedicated listeners.
  function transportOptions(peer: WebSocket): MeshTransportOptions {
    return { peer: peer as unknown as MeshTransportPeer, maxBufferedBytes };
  }

  function browserSocket(peer: WebSocket): BrowserSocket {
    return createBrowserTransport(transportOptions(peer));
  }

  function trunkTransport(peer: WebSocket): UpgradeSocket {
    return {
      ...createTrunkTransport(transportOptions(peer)),
      onMessage(listener) {
        peer.on('message', (data, isBinary) => {
          if (!isBinary) {
            closeSocket(peer, 1003);
            return;
          }
          listener(rawToBytes(data));
        });
      },
      onClose: (listener) => { peer.on('close', listener); },
    };
  }

  function wireBrowserPeer(peer: WebSocket, request: Request, upgrade: BrowserUpgrade): void {
    track(peer, true);
    const channel = browserSocket(peer);
    const inbound = new LinkSequence();
    const earlyMessages: BrowserRecord[] = [];
    let connection: BrowserConnection | undefined;
    let terminal = false;

    // One terminal outcome for the peer, whichever arrives first: a protocol
    // failure, a close, or a failed admission. It drops the records buffered
    // while admission was in flight, so a late admission can never replay them.
    function terminate(code: number): void {
      if (terminal) return;
      terminal = true;
      earlyMessages.length = 0;
      const active = connection;
      connection = undefined;
      active?.disconnect();
      closeSocket(peer, code);
    }

    function failProtocol(): void {
      if (terminal) return;
      options.audit.record('protocol-error');
      terminate(1008);
    }

    peer.on('message', (data, isBinary) => {
      if (terminal) return;
      if (isBinary) return failProtocol();
      const bytes = rawToBytes(data);
      if (bytes.byteLength < 1 || bytes.byteLength > TRUNK_RECORD_MAX_BYTES) return failProtocol();
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
      } catch {
        return failProtocol();
      }
      if (!inbound.accept(parsed)) return failProtocol();
      const record = parsed as BrowserRecord;
      if (connection) {
        connection.receive(record);
      } else if (earlyMessages.length < maxEarlyBrowserMessages) {
        earlyMessages.push(record);
      } else {
        failProtocol();
      }
    });

    peer.on('close', () => { terminate(1000); });

    const previousId = new URL(request.url).searchParams.get('previousConnectionId') ?? undefined;
    let admission: Promise<BrowserConnection | undefined>;
    try {
      admission = Promise.resolve(upgrade(request, channel, previousId));
    } catch (error) {
      admission = Promise.reject(error);
    }
    const tracked = admission.then((admitted) => {
      if (!admitted) {
        terminate(1008);
        return;
      }
      if (terminal || !accepting) {
        admitted.disconnect();
        closeSocket(peer, 1000);
        return;
      }
      connection = admitted;
      for (const record of earlyMessages.splice(0)) {
        if (terminal || !connection) break;
        connection.receive(record);
      }
    }, () => { terminate(1011); });
    admissions.add(tracked);
    void tracked.finally(() => { admissions.delete(tracked); });
  }

  function preflightUpgrade(request: RemoteMeshUpgradeRequest, socket: RemoteMeshUpgradeSocket): boolean {
    const raw = socket.request;
    if (!accepting || (request.route === browserUpgradePath && options.pending?.())) {
      rejectUpgrade(socket.socket, '503 Service Unavailable');
      return false;
    }
    if (request.route === browserUpgradePath) {
      const originOk = headerValue(raw.headers, 'origin') === options.origin;
      const cookieOk = cookieCount(headerValue(raw.headers, 'cookie'), options.cookieName) === 1;
      if (!browserUpgrade || !isUpgradeRequest(request.method, raw.headers) || !originOk) {
        options.audit.record('upgrade-refused');
        rejectUpgrade(socket.socket, '400 Bad Request');
        return false;
      }
      if (!cookieOk) {
        options.audit.record('upgrade-refused');
        rejectUpgrade(socket.socket, '401 Unauthorized');
        return false;
      }
      return true;
    }
    if (request.route === trunkUpgradePath) {
      const cleanTrunk = !raw.headers.origin && !raw.headers.cookie;
      if (!isUpgradeRequest(request.method, raw.headers) || !cleanTrunk || preAuth >= preAuthSockets) {
        rejectUpgrade(socket.socket, '400 Bad Request');
        return false;
      }
      return true;
    }
    rejectUpgrade(socket.socket, '404 Not Found');
    return false;
  }

  return {
    browserPort: {
      install(path, upgrade, prepare) {
        if (path !== browserUpgradePath) throw new Error('Invalid Remote browser mount');
        browserUpgrade = upgrade;
        prepareBrowser = prepare;
      },
    },

    upgrade: {
      paths: [browserUpgradePath, trunkUpgradePath],
      preflight: preflightUpgrade,
      async handle(request, socket) {
        if (!preflightUpgrade(request, socket)) return;
        const raw = socket.request;
        if (request.route === browserUpgradePath) {
          const browserRequest = requestFromUpgrade(raw, options.drain);
          if (await options.sessionUnverified?.(browserRequest)) {
            return rejectUpgrade(socket.socket, '503 Service Unavailable');
          }
          const action = prepareBrowser ? await prepareBrowser(browserRequest) : browserUpgrade;
          if (!accepting || socket.signal?.aborted || socket.accepting?.() === false || socket.socket.destroyed) {
            return rejectUpgrade(socket.socket, '503 Service Unavailable');
          }
          if (!action) {
            options.audit.record('upgrade-refused');
            return rejectUpgrade(socket.socket, '401 Unauthorized');
          }
          return browserServer.handleUpgrade(raw, socket.socket, socket.head, (peer) => {
            wireBrowserPeer(peer, browserRequest, action);
          });
        }
        if (request.route === trunkUpgradePath) {
          preAuth += 1;
          // The reservation is released on exactly one terminal outcome: the
          // peer is upgraded, the handshake is aborted, the socket errors, or
          // `handleUpgrade` throws. A reservation is never left behind.
          let reserved = true;
          const release = () => {
            if (!reserved) return;
            reserved = false;
            preAuth -= 1;
          };
          socket.socket.once('close', release);
          socket.socket.once('error', release);
          try {
            return trunkServer.handleUpgrade(raw, socket.socket, socket.head, (peer) => {
              release();
              track(peer);
              if (!options.trunk.dial(requestFromUpgrade(raw, options.drain), trunkTransport(peer))) closeSocket(peer, 1000);
            });
          } catch (error) {
            release();
            throw error;
          }
        }
      },
    },

    bufferedBytes() {
      let total = 0;
      for (const peer of peers) total += peer.bufferedAmount;
      return total;
    },

    closeBrowsers(code = 1000) {
      for (const peer of browserPeers) closeSocket(peer, code);
    },

    close(code = 1001) {
      // Closure is only reported once the transports and the broker connections
      // are actually down: the accounting below stays valid until then.
      closing ??= (async () => {
        accepting = false;
        // A peer that never answers the close frame is terminated: a suspended
        // client must not hold the shutdown of its host.
        await Promise.all([...peers].map((peer) => new Promise<void>((resolve) => {
          if (peer.readyState === peer.CLOSED) {
            resolve();
            return;
          }
          const timer = setTimeout(() => { peer.terminate(); }, closeTimeoutMs);
          peer.once('close', () => { clearTimeout(timer); resolve(); });
          closeSocket(peer, code);
        })));
        // Outstanding admissions settle against the now-closed peers: a late
        // admission disconnects its connection before closure resolves.
        while (admissions.size > 0) {
          await Promise.allSettled([...admissions]);
        }
        await Promise.all([closeServer(browserServer), closeServer(trunkServer)]);
        peers.clear();
        browserPeers.clear();
      })();
      return closing;
    },
  };
}
