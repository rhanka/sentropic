import { beforeEach, describe, expect, it } from 'vitest';
import { alike, player } from './fixtures/rooms/player.js';
import { Network, Service, World } from './fixtures/rooms/world.js';

// A phone that gives up an attempt and makes another: what it had sent on the first one can arrive last. The first rule of the
// trial, where the last to speak takes the seat, lost 76 games of 100 that way.

let world: World; let service: Service;
beforeEach(() => { world = new World(5); service = new Service(world); });

describe('rooms: what arrives late', () => {
  it('should never lose a seat to an attempt of the same phone, for 100 games on a network that often goes silent', () => {
    const all = Array.from({ length: 100 }, () => {
      const room = service.room();
      return [1, 2].map((seat) => {
        const page = service.connect(new Network(world, 15, 0.5), service.ticket(room, seat), { take: true });
        return { page, player: player(world, page.channel, seat, { cuts: 4, think: 60, cut: () => page.cut() }) };
      });
    });
    world.advance(300_000, () => all.flat().every(({ player: { outcome } }) => outcome));
    expect(all.flat().filter(({ page }) => page.all().includes('4002'))).toHaveLength(0);
    expect(all.filter(([one, two]) => alike([one!.player, two!.player]))).toHaveLength(100);
  });

  it('should refuse the attempt that speaks after the next one of the same device, and leave the next one alone', () => {
    const ticket = service.ticket(service.room()); const hello = service.hello(ticket); const net = new Network(world, 1);
    const first = service.by(net); world.advance(2); const second = service.by(net); world.advance(5);
    second.send(hello); world.advance(5); first.send(hello); world.advance(10);
    expect([first.end, second.end]).toEqual(['4002 replaced', undefined]);
  });

  it('should keep the order of arrival even if a higher serial speaks on the older connection', () => {
    const room = service.room(); const net = new Network(world, 1);
    const first = service.by(net); world.advance(2); const second = service.by(net); world.advance(5);
    second.send(service.hello(service.ticket(room))); world.advance(5); first.send(service.hello(service.ticket(room, 1, { serial: 2 }))); world.advance(10);
    expect([first.end, second.end]).toEqual(['4002 replaced', undefined]);
  });

  it('should ignore the move of a device that has lost the seat and does not know it yet (W20)', () => {
    const room = service.room(); const slow = new Network(world, 1); const first = service.by(slow); world.advance(3);
    first.send(service.hello(service.ticket(room))); world.advance(5); const opponent = service.enter(service.ticket(room, 2));
    slow.silence(100); first.send(Uint8Array.of(1, 3, 0, 0)); const second = service.enter(service.ticket(room)); world.advance(1_000);
    expect(first.end).toBe('4002 replaced');
    expect(opponent.got.map((bytes) => bytes[0])).not.toContain(2);
    second.send(Uint8Array.of(1, 2, 0, 0)); world.advance(10);
    expect([...opponent.got.at(-1) ?? []]).toEqual([2, 1, 2]);
  });

  it('should not let a phone that comes back by itself take the seat from the tablet of its player', () => {
    const lift = new Network(world); const ticket = service.ticket(service.room());
    const phone = service.connect(lift, ticket, { take: true }); world.advance(300);
    lift.silence(60_000); world.advance(1_200);
    const tablet = service.connect(new Network(world), ticket, { take: true }); world.advance(70_000);
    expect([phone.all(), tablet.all()]).toEqual(['open, lost, closed 4002', 'open']);
    // Then its player asks for the seat.
    const again = service.connect(new Network(world), ticket, { take: true, life: phone.channel.place!.life }); world.advance(300);
    expect([again.all(), tablet.all()]).toEqual(['open', 'open, closed 4002']);
  });

  it('should leave one connection in the service, and no `replaced`, when the page asks again during its first attempts', () => {
    const page = service.connect(new Network(world, 40), service.ticket(service.room()), { take: true });
    for (let i = 0; i < 4; i += 1) { world.advance(60); page.channel.retry(); }
    world.advance(2_000); expect(page.all()).toBe('open'); expect(page.sockets).toHaveLength(5);
    expect(page.sockets.map(({ end }) => end)).not.toContain('4002 replaced'); expect(service.engine.measures().rooms).toBe(1);
  });

  it('should see within 3 s, when the page is visible again, that a connection that looks open is dead', () => {
    const net = new Network(world); const page = service.connect(net, service.ticket(service.room()), { take: true }); world.advance(300);
    net.silence(3_600_000); world.advance(200); page.channel.retry(); const from = world.now();
    expect(world.advance(9_000, () => page.channel.state === 'lost')).toBe(true);
    expect(world.now() - from).toBeLessThanOrEqual(3_000);
  });
});
