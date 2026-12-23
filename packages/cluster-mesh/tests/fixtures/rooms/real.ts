import { createServer } from 'node:http';
import { createRequire, findPackageJSON } from 'node:module';
import type { AddressInfo } from 'node:net';
import { connectWith, type Connection, type ConnectOptions } from '@sentropic/contracts/rooms';
import type { WebSocketServerClass } from '../../../src/connection/websocket.js';
import { createRoomsNamespaceModule } from '../../../src/compose/rooms.js';
import { createClusterMeshUpgradeBridge } from '../../../src/hono/upgrade-bridge.js';
import { createRooms, type RoomsOptions, type RoomsService } from '../../../src/rooms/index.js';
import { rules } from './script.js';
import { origin } from './world.js';

// The service as a program mounts it: real sockets, the bridge of the mesh, a real rules process.

/** The part of the client of `ws` that the tests use. */
export interface Client {
  readyState: number; readonly OPEN: number;
  on(event: 'open' | 'error', listener: () => void): this;
  on(event: 'message', listener: (data: Buffer, binary: boolean) => void): this;
  on(event: 'close', listener: (code: number, reason: Buffer) => void): this;
  send(data: string | Uint8Array): void; close(): void; terminate(): void;
}
// `ws` is not among the first level of the locked tools of this package: this is the copy that comes with engram.
const engram = findPackageJSON('@sentropic/engram', import.meta.url);
if (!engram) throw new Error('engram is not installed');
export const { WebSocket, WebSocketServer } = createRequire(engram)('ws') as { WebSocket: new (url: string, options?: { origin?: string }) => Client; WebSocketServer: WebSocketServerClass };

/** Waits for a fact, not for a time; the limit is the one of the test. */
export async function until(fact: () => unknown): Promise<void> { while (!fact()) await new Promise((next) => { setTimeout(next, 2); }); }

export interface Served { readonly rooms: RoomsService; readonly url: string; readonly paths: readonly string[]; readonly logs: string[]; stop(): Promise<void> }
export async function serve(options: Omit<RoomsOptions, 'WebSocketServer' | 'log'>): Promise<Served> {
  const logs: string[] = [];
  const log = (message: string): void => { logs.push(message); };
  const rooms = createRooms({ ...options, WebSocketServer, log });
  const nobody = (): never => { throw new Error('the rooms asked who somebody is'); };
  const bridge = createClusterMeshUpgradeBridge({ namespaces: [createRoomsNamespaceModule({ enabled: true, rooms })], context: { verify: nobody }, receipts: { append: nobody }, log });
  const server = createServer(); server.on('upgrade', (request, socket, head) => bridge.handle(request, socket, head));
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  return { rooms, logs, paths: bridge.paths, url: `ws://127.0.0.1:${(server.address() as AddressInfo).port}/rooms/ws`, async stop() { await rooms.close(); server.close(); } };
}

/** `connect` of the browser over `ws`, which can say where its page comes from. `heard`: all that the service sends. */
export function page(url: string, ticket: string, options: Partial<ConnectOptions> = {}): { channel: Connection; heard: Buffer[]; cut(): void } {
  const heard: Buffer[] = []; let socket: Client | undefined;
  const channel = connectWith({
    socket: (address) => { socket = new WebSocket(address, { origin }); socket.on('message', (data) => { heard.push(Buffer.from(data)); }); return socket as unknown as WebSocket; },
    now: Date.now, random: Math.random, bytes: (length) => crypto.getRandomValues(new Uint8Array(length)), page: () => origin,
    after: (ms, run) => { const timer = setTimeout(run, ms); return () => { clearTimeout(timer); }; },
  })(ticket, { rules, take: true, base: url.replace(/^ws/, 'http').replace(/\/rooms\/ws$/, ''), ...options });
  return { channel, heard, cut: () => socket?.terminate() };
}
