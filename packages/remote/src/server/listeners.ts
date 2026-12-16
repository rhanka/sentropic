import { createServer } from 'node:http';
import type { IncomingMessage, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer } from 'ws';
import type { RawData, WebSocket } from 'ws';
import type { BrokerAudit } from '../audit/broker.ts';
import type { BrowserFrame, BrowserRecord, BrokerSocket } from '../broker/protocol.ts';
import { remoteMounts } from '../ports/remote.ts';
import { LinkSequence, TRUNK_RECORD_MAX_BYTES } from './jcs-wire.ts';
import type { BrowserConnection, BrowserUpgrade } from './remote.ts';
import type { StaticTrunkConnection, UpgradeSocket } from './trunk-v1-static.ts';

/** Public listener serving the shell, auth routes, kill switch, and WS upgrades. */
export const publicPort = 8080;

/** Private listener serving health probes only; never exposed through ingress. */
export const healthPort = 9090;

const browserPath = '/ws/v1';
const maxPayload = 32_772;
const preAuthSockets = 64;
const maxEarlyBrowserMessages = 16;

export type TrunkDial = (
  request: Request, transport: UpgradeSocket,
) => StaticTrunkConnection | undefined;

export interface ListenersOptions {
  readonly app: { fetch(request: Request): Response | Promise<Response> };
  readonly audit: BrokerAudit;
  readonly origin: string;
  readonly cookieName: string;
  readonly trunk: { readonly dial: TrunkDial };
  /** Health probes answer for their path on the private listener and return `undefined` otherwise. */
  readonly health: (request: Request) => Promise<Response | undefined>;
  /** Optional bind address; defaults to `0.0.0.0`. */
  readonly host?: string;
}

export interface RemoteListeners {
  /** Adapter passed to `createRemoteServer({ browser: listeners.browserPort })`. */
  readonly browserPort: { install(path: typeof browserPath, upgrade: BrowserUpgrade): void };
  listenPublic(port?: number): Promise<number>;
  listenHealth(port?: number): Promise<number>;
  replaceTrunk(trunk: { readonly dial: TrunkDial }): void;
  stopAccepting(): void;
  closeBrowsers(code?: number): void;
  close(): Promise<void>;
}

function cookieCount(cookie: string | undefined, name: string): number {
  if (!cookie) return 0;
  return cookie.split(';').map((part) => part.trim())
    .filter((part) => part.split('=', 1)[0] === name).length;
}

function isUpgradeRequest(request: Request): boolean {
  const headers = request.headers;
  const tokens = (headers.get('connection') ?? '').toLowerCase().split(',').map((token) => token.trim());
  return request.method === 'GET' && tokens.includes('upgrade') &&
    (headers.get('upgrade') ?? '').toLowerCase() === 'websocket' && Boolean(headers.get('sec-websocket-key'));
}

function isBrowserUpgrade(request: Request, origin: string, cookieName: string): boolean {
  return isUpgradeRequest(request) && request.headers.get('origin') === origin &&
    cookieCount(request.headers.get('cookie') ?? undefined, cookieName) === 1;
}

function isTrunkUpgrade(request: Request): boolean {
  return isUpgradeRequest(request) && !request.headers.has('origin') && !request.headers.has('cookie');
}

function requestFromUpgrade(request: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) headers.append(name, item);
  }
  return new Request('http://' + (request.headers.host ?? '127.0.0.1') + (request.url ?? '/'),
    { method: request.method, headers });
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

function trunkTransport(peer: WebSocket): UpgradeSocket {
  const inflight = new Set<Promise<void>>();
  return {
    write(bytes) {
      if (peer.readyState !== peer.OPEN) return false;
      const pending = new Promise<void>((resolve) => {
        peer.send(bytes, { binary: true }, () => resolve());
      }).finally(() => { inflight.delete(pending); });
      inflight.add(pending);
      return true;
    },
    flush: () => Promise.all(inflight).then(() => undefined),
    close: (code = 1000) => { closeSocket(peer, code); },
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

function browserSocket(peer: WebSocket): BrokerSocket<BrowserFrame> {
  const inflight = new Set<Promise<void>>();
  return {
    write(frame) {
      if (peer.readyState !== peer.OPEN) return false;
      const pending = new Promise<void>((resolve) => {
        peer.send(JSON.stringify(frame), () => resolve());
      }).finally(() => { inflight.delete(pending); });
      inflight.add(pending);
      return true;
    },
    flush: () => Promise.all(inflight).then(() => undefined),
    close(reason) {
      const code = reason === 'draining' ? 1001 : reason === 'protocol-error' ? 1008 : 1000;
      closeSocket(peer, code);
    },
  };
}

function rejectUpgrade(socket: Duplex, status = '400 Bad Request'): void {
  if (socket.destroyed) return;
  socket.end('HTTP/1.1 ' + status + '\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
}

function listen(server: Server, port: number, host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve((server.address() as AddressInfo).port);
    });
  });
}

export function createRemoteListeners(options: ListenersOptions): RemoteListeners {
  const host = options.host ?? '0.0.0.0';
  const browserServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload });
  const trunkServer = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload });
  const servers: Server[] = [];
  const peers = new Set<WebSocket>();
  const browserPeers = new Set<WebSocket>();
  let browserUpgrade: BrowserUpgrade | undefined;
  let trunk = options.trunk;
  let accepting = true;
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

  const appListener = getRequestListener(async (request) => {
    if (!accepting) return new Response(null, { status: 503, headers: { 'Cache-Control': 'no-store' } });
    return options.app.fetch(request);
  });

  const healthListener = getRequestListener(async (request) => {
    const response = await options.health(request).catch(() => undefined);
    return response ?? new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  });

  function wireBrowserPeer(peer: WebSocket, request: Request, upgrade: BrowserUpgrade): void {
    track(peer, true);
    const channel = browserSocket(peer);
    const inbound = new LinkSequence();
    const earlyMessages: BrowserRecord[] = [];
    let connection: BrowserConnection | undefined;
    let peerClosed = false;

    function failProtocol(): void {
      options.audit.record('protocol-error');
      const active = connection;
      connection = undefined;
      active?.disconnect();
      closeSocket(peer, 1008);
    }

    function parseBrowserMessage(data: RawData, isBinary: boolean): BrowserRecord | undefined {
      if (isBinary) return undefined;
      const bytes = rawToBytes(data);
      if (bytes.byteLength < 1 || bytes.byteLength > TRUNK_RECORD_MAX_BYTES) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.from(bytes).toString('utf8'));
      } catch {
        return undefined;
      }
      if (!inbound.accept(parsed)) return undefined;
      return parsed as BrowserRecord;
    }

    peer.on('message', (data, isBinary) => {
      if (peerClosed) return;
      const record = parseBrowserMessage(data, isBinary);
      if (!record) return failProtocol();
      if (connection) {
        connection.receive(record);
      } else if (earlyMessages.length < maxEarlyBrowserMessages) {
        earlyMessages.push(record);
      } else {
        failProtocol();
      }
    });

    peer.on('close', () => {
      peerClosed = true;
      const active = connection;
      connection = undefined;
      active?.disconnect();
    });

    const previousId = new URL(request.url).searchParams.get('previousConnectionId') ?? undefined;
    void upgrade(request, channel, previousId).then((admitted) => {
      if (!admitted) {
        closeSocket(peer, 1008);
        return;
      }
      if (peerClosed || !accepting) {
        admitted.disconnect();
        closeSocket(peer, 1000);
        return;
      }
      connection = admitted;
      for (const record of earlyMessages.splice(0)) {
        if (peerClosed || !connection) break;
        connection.receive(record);
      }
    }, () => {
      closeSocket(peer, 1011);
    });
  }

  function onBrowserUpgrade(
    socketRequest: IncomingMessage, request: Request, socket: Duplex, head: Buffer,
  ): void {
    const upgrade = browserUpgrade;
    if (!accepting || !upgrade || !isBrowserUpgrade(request, options.origin, options.cookieName)) {
      options.audit.record('upgrade-refused');
      return rejectUpgrade(socket);
    }
    browserServer.handleUpgrade(socketRequest, socket, head, (peer) => {
      wireBrowserPeer(peer, request, upgrade);
    });
  }

  function onTrunkUpgrade(
    socketRequest: IncomingMessage, request: Request, socket: Duplex, head: Buffer,
  ): void {
    if (!accepting || !isTrunkUpgrade(request) || preAuth >= preAuthSockets) {
      return rejectUpgrade(socket);
    }
    preAuth += 1;
    trunkServer.handleUpgrade(socketRequest, socket, head, (peer) => {
      preAuth -= 1;
      track(peer);
      if (!trunk.dial(request, trunkTransport(peer))) closeSocket(peer, 1000);
    });
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (!accepting) return rejectUpgrade(socket, '503 Service Unavailable');
    let parsed: Request;
    try {
      parsed = requestFromUpgrade(request);
    } catch {
      return rejectUpgrade(socket);
    }
    switch (new URL(parsed.url).pathname) {
      case browserPath:
        onBrowserUpgrade(request, parsed, socket, head);
        return;
      case remoteMounts.trunk:
        onTrunkUpgrade(request, parsed, socket, head);
        return;
      default:
        rejectUpgrade(socket, '404 Not Found');
    }
  }

  return {
    browserPort: {
      install(path, upgrade) {
        if (path !== browserPath) throw new Error('Invalid Remote browser mount');
        browserUpgrade = upgrade;
      },
    },

    listenPublic(port = publicPort) {
      const server = createServer(appListener);
      server.on('upgrade', handleUpgrade);
      servers.push(server);
      return listen(server, port, host);
    },

    listenHealth(port = healthPort) {
      const server = createServer(healthListener);
      servers.push(server);
      return listen(server, port, host);
    },

    replaceTrunk(next) {
      if (typeof next?.dial !== 'function') throw new Error('Invalid Remote trunk adapter');
      trunk = next;
    },

    stopAccepting() {
      accepting = false;
    },

    closeBrowsers(code = 1000) {
      for (const peer of [...browserPeers]) closeSocket(peer, code);
    },

    close() {
      accepting = false;
      for (const peer of [...peers]) closeSocket(peer, 1001);
      peers.clear();
      browserPeers.clear();
      browserServer.close();
      trunkServer.close();
      closing ??= Promise.all(servers.map((server) => new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => { resolve(); });
      }))).then(() => undefined);
      return closing;
    },
  };
}
