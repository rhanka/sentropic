import { randomBytes } from 'node:crypto';
import type { ClusterMeshNamespaceUpgrade } from '@sentropic/contracts';
import { ends } from '@sentropic/contracts/rooms';
import { Hono } from 'hono';
import { createWebSocketEndpoint, type WebSocketServerClass } from '../connection/websocket.js';
import type { ClusterMeshUpgradeSocket } from '../hono/plugin.js';
import { systemClock, type Clock } from './clock.js';
import { createEngine } from './engine.js';
import { canConfine, forkRules, type StartRules } from './runner.js';
import type { RoomsApps } from './ticket.js';

export type { Clock } from './clock.js';
export type { StartRules } from './runner.js';
export { signTicket, type RoomsApp, type RoomsApps } from './ticket.js';

export interface RoomsOptions {
  readonly apps: RoomsApps;
  /** The class of `ws` 8: the optional peer of this package, installed by the program that hosts the rooms. */
  readonly WebSocketServer: WebSocketServerClass;
  /** Counts and reasons: never a ticket, a room, an address or a message. */
  readonly log?: (message: string) => void;
  /** For tests. */
  readonly clock?: Clock;
  readonly random?: (length: number) => Uint8Array;
  readonly startRules?: StartRules;
}

export interface RoomsService {
  /** Nothing is served by plain HTTP in this delivery. */
  readonly router: Hono;
  /** `/rooms/ws`. */
  readonly upgrade: ClusterMeshNamespaceUpgrade<ClusterMeshUpgradeSocket>;
  measures(): { readonly rooms: number; readonly processes: number; readonly connections: number; readonly waiting: number; readonly bufferedBytes: number };
  /** Ends the rounds, closes the connections and stops the rules. The devices come back by themselves. */
  close(): Promise<void>;
}

const wire = { maxPayloadBytes: 8_192, maxBufferedBytes: 65_536, maxWaiting: 64, silenceMs: 30_000 } as const;

/**
 * The service of the rooms on one node, in memory: a restart ends every round. A program mounts it through
 * `createRoomsNamespaceModule`. It refuses to start with a wrong list of apps, or where the rules could reach the network.
 */
export function createRooms(options: RoomsOptions): RoomsService {
  const { apps, WebSocketServer, clock = systemClock, random = randomBytes, startRules = forkRules, log = () => undefined } = options;
  if (startRules === forkRules && !canConfine()) throw new Error('Rooms: this version of Node cannot refuse the network to the rules of an app; it takes 25 or later');
  const engine = createEngine({ apps, clock, random, startRules, log });
  const origins = new Set(Object.values(apps).flatMap((app) => app.origins));
  const endpoint = createWebSocketEndpoint({
    WebSocketServer, ...wire, full: { code: ends.slow, reason: 'slow' }, after: clock.after,
    // Any app at the door; the engine then compares it with the app of the ticket.
    admit: ({ headers }) => headers.origin !== undefined && origins.has(headers.origin),
    accept: (connection, settled) => engine.attach(connection, settled),
  });
  return {
    router: new Hono(),
    upgrade: { paths: ['/ws'], handle: (_request, { request, socket, head }) => endpoint.handle(request, socket, head) },
    measures: () => ({ ...engine.measures(), ...endpoint.measures() }),
    async close() { engine.stop(); await endpoint.close(ends.moved, 'moved'); },
  };
}
