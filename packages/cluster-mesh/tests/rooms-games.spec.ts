import { describe, expect, it } from 'vitest';
import { alike, player, type Player } from './fixtures/rooms/player.js';
import { Network, Service, World } from './fixtures/rooms/world.js';

// Whole games in memory, on one clock and one drawn chance: the same devices, cuts and results each time. Over real sockets and
// with a real rules process: the end of this file.

type Pair = readonly [Player, Player];
function pairs(service: Service, count: number, options: { cuts?: number; think?: number; net?: () => Network } = {}): Pair[] {
  const { world } = service;
  return Array.from({ length: count }, () => {
    const room = service.room();
    const seat = (number: number): Player => {
      const page = service.connect(options.net?.() ?? new Network(world), service.ticket(room, number), { take: true });
      return player(world, page.channel, number, { ...options, cut: () => page.cut() });
    };
    return [seat(1), seat(2)] as const;
  });
}
const finished = (all: readonly Pair[]) => (): boolean => all.every((pair) => pair.every(({ outcome }) => outcome));
const report = (all: readonly Pair[]) => ({
  same: all.filter(alike).length,
  others: all.filter((pair) => !alike(pair)).slice(0, 3).map((pair) => pair.map(({ outcome, channel, moves }) => outcome ?? `${channel.state} ${moves()}`)),
});

describe('rooms: whole games', () => {
  it('should end the same on both devices for 200 games and their second round, each device cut twice', () => {
    const world = new World(7); const service = new Service(world);
    const all = pairs(service, 200, { cuts: 2 });
    world.advance(120_000, finished(all));
    expect(report(all)).toEqual({ same: 200, others: [] });
    expect(all.flat().reduce((sum, { backs }) => sum + backs.length, 0)).toBeGreaterThan(700);
    world.advance(5_000);
    expect(service.engine.measures().rooms).toBe(0);
    expect(service.rules.rooms()).toBe(0);
    expect(service.rules.starts).toBe(1);
  });

  it('should end the same when the rules process ends three times under 200 games', () => {
    const world = new World(8); const service = new Service(world);
    const all = pairs(service, 200, { cuts: 2, think: 60 });
    for (let i = 0; i < 3; i += 1) { world.advance(300); service.rules.end(); }
    world.advance(120_000, finished(all));
    expect(report(all)).toEqual({ same: 200, others: [] });
    expect(service.rules.starts).toBe(4);
  });

  it.each([6_000, 30_000])('should bring every device back after a silence of %i ms of the whole network', (silence) => {
    const world = new World(9); const service = new Service(world); const nets: Network[] = [];
    const all = pairs(service, 20, { think: 400, net: () => { const net = new Network(world); nets.push(net); return net; } });
    world.advance(1_000);
    const devices = all.flat();
    expect(devices.every(({ channel }) => channel.state === 'open')).toBe(true);
    for (const net of nets) net.silence(silence);
    world.advance(silence);
    const back = world.now();
    expect(world.advance(10_000, () => devices.every(({ channel }) => channel.state === 'open'))).toBe(true);
    expect(world.now() - back).toBeLessThan(6_000);
    world.advance(120_000, finished(all));
    expect(report(all)).toEqual({ same: 20, others: [] });
  });
});
