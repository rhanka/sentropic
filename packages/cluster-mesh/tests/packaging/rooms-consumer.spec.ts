import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { rules, source } from '../fixtures/rooms/script.js';
import { enabled, fixtureDir, nodeJson, TSC_CASES, tsc } from './helpers.js';

// The packed bytes of the rooms, installed without `ws`: a rules process of the package itself answers a device.
const FIXTURE = 'pages-consumer';

const CONSUMER = `
import { connect, ends, type RoomCode } from '@sentropic/contracts/rooms';
import { createRoomsNamespaceModule } from '@sentropic/cluster-mesh/compose/rooms';
import { createRooms, signTicket, type RoomsOptions, type RoomsService } from '@sentropic/cluster-mesh/rooms';
declare const options: RoomsOptions;
const rooms: RoomsService = createRooms(options);
export const module = createRoomsNamespaceModule({ enabled: true, rooms });
export const used: unknown[] = [connect, ends.done, signTicket];
export type Script = RoomCode;
`;

const PROBE = `
import { generateKeyPairSync } from 'node:crypto';
import { createRooms, signTicket } from '@sentropic/cluster-mesh/rooms';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const now = Date.now(); const listeners = {}; const said = [];
const peer = { readyState: 1, OPEN: 1, CLOSED: 3, bufferedAmount: 0, on(event, listener) { listeners[event] = listener; }, ping() {}, terminate() {},
  send(data, options, done) { said.push(typeof data === 'string' ? JSON.parse(data).seat : [...data]); done(); }, close(code) { said.push(code); listeners.close(); } };
class WebSocketServer { handleUpgrade(request, socket, head, done) { done(peer); } close() {} }
const options = { WebSocketServer, apps: { games: { origins: ['https://games.example'], keys: [{ key: publicKey, until: now + 60000 }], source: ${JSON.stringify(source)}, rules: '${rules}', rooms: 1 } } };
let rooms; try { rooms = createRooms(options); } catch (error) { console.log(JSON.stringify({ said: [error.message] })); process.exit(0); }
rooms.upgrade.handle({}, { request: { method: 'GET', headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': 'x', origin: 'https://games.example' } }, socket: { once() {} }, head: Buffer.alloc(0) });
const ticket = signTicket({ app: 'games', game: 'line', room: 'A'.repeat(22), seats: 2, seat: 1, serial: 1, from: now, until: now + 60000 }, privateKey);
listeners.message(Buffer.from(JSON.stringify({ ticket, rules: '${rules}', device: 'B'.repeat(16), take: true })), false);
const end = Date.now() + 4000; while (said.length < 3 && Date.now() < end) await new Promise((next) => setTimeout(next, 5));
await rooms.close(); console.log(JSON.stringify({ said }));
`;

describe.skipIf(!enabled)('packed candidate rooms consumer', () => {
  it('should run the rules of an app from the installed package, without `ws`', () => {
    expect(existsSync(join(fixtureDir(FIXTURE), 'node_modules/ws'))).toBe(false);
    const { said } = nodeJson<{ said: unknown[] }>(fixtureDir(FIXTURE), PROBE);
    // Under 25, Node cannot refuse the network to the rules: the service does not start.
    if (process.allowedNodeEnvironmentFlags.has('--allow-net')) expect(said).toEqual([1, [4, 1, 1], [3, 0, 0], 1001]);
    else expect(said).toEqual([expect.stringContaining('it takes 25 or later')]);
  });

  it.each(TSC_CASES)('should type-check in the consumer (%o)', (options) => {
    const run = tsc(fixtureDir(FIXTURE), 'rooms', CONSUMER, options);
    expect(run.stdout + run.stderr).toBe('');
    expect(run.status).toBe(0);
  });
});
