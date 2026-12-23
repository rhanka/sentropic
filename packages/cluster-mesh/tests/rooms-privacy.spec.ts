import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createClusterMeshPlugin, type ClusterMeshPluginOptions } from '../src/hono/plugin.js';
import { createRoomsNamespaceModule } from '../src/compose/rooms.js';
import { createRooms } from '../src/rooms/index.js';
import { alike, player } from './fixtures/rooms/player.js';
import { page, serve, until, WebSocketServer } from './fixtures/rooms/real.js';
import { rules, source } from './fixtures/rooms/script.js';
import { origin, Service, World } from './fixtures/rooms/world.js';

// Real sockets, the bridge of the mesh and a real rules process: what a program would mount, and all that it says.

const from = Date.now();
const world = new World(); const signer = new Service(world);
const apps = { games: { origins: [origin], keys: [...signer.apps.games!.keys], source, rules, rooms: 50 } };
const real = { random: Math.random, now: Date.now, after: (ms: number, run: () => void) => setTimeout(run, ms) };
const dates = { from: from - 60_000, until: from + 3_600_000 };

describe('rooms: the whole service', () => {
  it('should play cut games to the same end, and never say a ticket, a room, an address or a message', async () => {
    const written: string[] = [];
    const outputs = [process.stdout, process.stderr].map((stream) => {
      const write = stream.write;
      stream.write = ((data: string | Uint8Array, ...rest: never[]) => { written.push(String(data)); return write.call(stream, data as never, ...rest); }) as typeof stream.write;
      return () => { stream.write = write; };
    });
    const service = await serve({ apps }); const secrets: string[] = []; const heard: Buffer[][] = [];
    try {
      const pairs = Array.from({ length: 5 }, () => {
        const room = signer.room(); secrets.push(room);
        const seat = (number: number) => {
          const ticket = signer.ticket(room, number, dates); secrets.push(ticket, ticket.split('.')[1]!);
          const one = page(service.url, ticket); heard.push(one.heard);
          return player(real, one.channel, number, { think: 10, cuts: 1, cut: one.cut });
        };
        return [seat(1), seat(2)] as const;
      });
      await until(() => pairs.flat().every(({ outcome }) => outcome));
      expect(pairs.filter((pair) => !alike(pair)).map((pair) => pair.map(({ outcome }) => outcome))).toEqual([]);
      const bad = page(service.url, signer.ticket(signer.room(), 1, { ...dates, game: 'throws' })); const ends: (number | undefined)[] = [];
      bad.channel.onState((state, end) => { if (state === 'closed') ends.push(end?.code); });
      await until(() => bad.channel.state === 'open'); bad.channel.send(Uint8Array.of(83, 69, 67)); await until(() => ends.length);
      expect(ends).toEqual([4001]);
      const refused = page(service.url, `${secrets[1]}x`); await until(() => refused.channel.state === 'closed');
      await until(() => service.rooms.measures().rooms === 0 && service.rooms.measures().connections === 0);
      expect(service.rooms.measures()).toMatchObject({ rooms: 0, connections: 0, waiting: 0, bufferedBytes: 0 });
    } finally { await service.stop(); for (const undo of outputs) undo(); }
    expect(service.paths).toEqual(['/rooms/ws']);
    const said = [...service.logs, ...written].join('\n'); const sent = heard.flat().map((data) => data.toString('latin1')).join('\n');
    for (const secret of secrets) { expect(said).not.toContain(secret); expect(sent).not.toContain(secret); }
    expect(said).not.toMatch(/127\.0\.0\.1|games\.example|83 69 67|quotes/); expect(sent).not.toContain('127.0.0.1');
    expect(new Set(service.logs)).toEqual(new Set(['room closed: done', 'room closed: failed', 'room ended by an error of its rules: Error']));
  });

  it('should write nowhere but through `log`', () => {
    const folder = fileURLToPath(new URL('../src/rooms/', import.meta.url));
    const text = readdirSync(folder).map((name) => readFileSync(`${folder}${name}`, 'utf8')).join('\n');
    expect(text).not.toMatch(/console\.|process\.stderr|writeFile|createWriteStream/);
  });

  it('should mount at /rooms, ask nobody who a player is, and measure numbers only', async () => {
    const rooms = createRooms({ apps, WebSocketServer, startRules: () => ({ send() {}, stop() {}, residentMb: () => 0 }) });
    const nobody = (): never => { throw new Error('asked who somebody is'); };
    const runtime = { context: { verify: nobody }, receiptPort: { append: nobody } } as unknown as ClusterMeshPluginOptions['runtime'];
    const app = createClusterMeshPlugin({ runtime, namespaces: [createRoomsNamespaceModule({ enabled: true, rooms })] });
    for (const path of ['/rooms', '/rooms/ws', '/rooms/health']) expect((await app.request(path)).status).toBe(404); // nothing by plain HTTP in this delivery
    expect(Object.values(rooms.measures()).every((value) => typeof value === 'number')).toBe(true); await rooms.close();
    const off = createClusterMeshPlugin({ runtime, namespaces: [createRoomsNamespaceModule({ enabled: false })] });
    expect((await off.request('/rooms/ws')).status).toBe(404);
  });

  it('should refuse to start with a wrong list of apps', () => {
    expect(() => createRooms({ apps: { games: { ...apps.games, rules: 'a'.repeat(64) } }, WebSocketServer })).toThrow('not the one that is announced');
  });

  it('should keep nothing of a closed room, and give the same link a room with another life', () => {
    const service = new Service(new World(9)); const room = service.room();
    const life = (at: number) => (JSON.parse(at < 0 ? '{}' : one!.texts[0]!) as { life: string }).life.slice(0, 12);
    let one = service.enter(service.ticket(room, 1, { game: 'over' })); const first = life(0); one.send(Uint8Array.of(1)); service.world.advance(3_000);
    expect(one.end).toBe('4000 done'); expect([service.engine.measures().rooms, service.rules.rooms()]).toEqual([0, 0]);
    one = service.enter(service.ticket(room, 1, { game: 'over' })); expect(life(0)).not.toBe(first);
    service.engine.stop(); service.world.advance(10_000); expect(service.world.pending()).toBe(0);
  });
});
