import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { limits } from '../src/rooms/engine.js';
import { signTicket } from '../src/rooms/ticket.js';
import { rules, source } from './fixtures/rooms/script.js';
import { Network, origin, Service, World, type Socket } from './fixtures/rooms/world.js';

let world: World; let service: Service; let room: string;
beforeEach(() => { world = new World(3); service = new Service(world); room = service.room(); });
const minute = 60_000; const hour = 60 * minute;
const state = (socket: Socket): string => socket.end ?? 'open';
const place = (socket: Socket) => JSON.parse(socket.texts[0] ?? 'null') as { seat: number; life: string; connection: number };
const say = (socket: Socket, ...bytes: number[]): void => { socket.send(Uint8Array.from(bytes)); world.advance(10); };
const last = (socket: Socket): string => (socket.got.at(-1) ?? []).join(' ');
/** The same device after a reload of its page: its name is at the end of `life`. */
const back = (life: string) => ({ life, device: life.slice(-16), take: undefined });

describe('rooms: who enters', () => {
  it('should give a seat, then the whole state, and answer the texts', () => {
    const one = service.enter(service.ticket(room));
    expect(place(one)).toEqual({ seat: 1, life: expect.stringMatching(/^[\w-]{28}$/), connection: 1 });
    expect(one.got.map((bytes) => bytes.join(' '))).toEqual(['4 1 1', '3 0 0']);
    one.send('?'); one.send('voice'); world.advance(10);
    expect(one.texts.slice(1)).toEqual(['!', 'unknown']);
    expect(state(one)).toBe('open');
  });

  it.each<[string, object, string]>([
    ['a ticket for later', { from: 10 * minute, until: 20 * minute }, '4003 early'], ['a ticket that has ended', { from: -10_000, until: -1 }, '4003 late'],
    ['a ticket in five minutes at most', { from: 5 * minute, until: 6 * minute }, 'open'], ['a third seat of two', { seat: 3 }, '4003 ticket'],
  ])('should tell %s', (_what, { from = 0, until = hour, ...extra }: { from?: number; until?: number }, wanted) => {
    expect(state(service.enter(service.ticket(room, 1, { from: world.now() + from, until: world.now() + until, ...extra })))).toBe(wanted);
  });

  it('should refuse a first message that is not a good greeting', () => {
    const first = (data: string | Uint8Array): string => { const socket = service.by(new Network(world, 1)); world.advance(3); socket.send(data); world.advance(10); return state(socket); };
    const ticket = service.ticket(room);
    for (const wrong of ['', '{', 'null', '[]', '"text"', '{}', Uint8Array.of(1),
      service.hello(ticket, { device: undefined }), service.hello(ticket, { device: 'short' }), service.hello(ticket, { more: 'x'.repeat(4_096) })]) expect(first(wrong)).toBe('4003 ticket');
    expect(first(service.hello(ticket))).toBe('open');
  });

  it('should close a connection that says nothing for 5 s, and count nobody twice', () => {
    const socket = service.by(new Network(world, 1));
    world.advance(4_990); expect(state(socket)).toBe('open');
    world.advance(20); expect(state(socket)).toBe('4012 slow');
    socket.send(service.hello(service.ticket(room))); world.advance(10);
    expect(service.engine.measures().rooms).toBe(0);
  });

  it('should refuse a page of another app that spends a good ticket (W13), and one without an address', () => {
    const other = generateKeyPairSync('ed25519');
    const two = new Service(world, { ...service.apps, else: { origins: ['https://else.example'], keys: [{ key: other.publicKey, until: world.now() + hour }], source, rules, rooms: 1 } });
    expect(state(two.enter(two.ticket(room), {}, 'https://else.example'))).toBe('4003 origin');
    const bare = two.by(new Network(world, 1), ''); world.advance(3); bare.send(two.hello(two.ticket(room))); world.advance(10);
    expect(state(bare)).toBe('4003 origin');
    expect(state(two.enter(two.ticket(room), {}, origin))).toBe('open');
    // The rooms are counted for each app (50 and not 200 for all, first review).
    const elsewhere = (where: string) => two.enter(signTicket({
      app: 'else', game: 'line', room: where, seats: 2, seat: 1, serial: 1, from: world.now(), until: world.now() + minute,
    }, other.privateKey), {}, 'https://else.example');
    expect([state(elsewhere(service.room())), state(elsewhere(service.room())), state(two.enter(two.ticket(service.room())))]).toEqual(['open', '4010 full', 'open']);
  });

  it('should answer other rules with the ones it has, and open nothing', () => {
    expect(state(service.enter(service.ticket(room), { rules: 'a'.repeat(64) }))).toBe(`4005 ${rules}`);
    expect(service.engine.measures().rooms).toBe(0);
  });

  it('should refuse another game, number of seats or options than the first ticket of the room (W11)', () => {
    service.enter(service.ticket(room));
    for (const extra of [{ options: 'AAAA' }, { seats: 3 }, { game: 'echo' }]) expect(state(service.enter(service.ticket(room, 2, extra)))).toBe('4003 room');
    expect(state(service.enter(service.ticket(room, 2)))).toBe('open');
  });

  it('should withdraw a ticket with a higher serial only, never by a date (W11)', () => {
    const seat = (serial: number, from = 0) => service.enter(service.ticket(room, 2, { serial, from: world.now() + from }));
    const five = seat(5); expect(state(seat(4))).toBe('4003 serial'); expect(state(five)).toBe('open');
    const six = seat(6, -1_000); expect([state(five), state(six)]).toEqual(['4002 replaced', 'open']);
    expect([state(seat(5)), state(six)]).toEqual(['4003 serial', 'open']);
  });

  it('should keep a taken seat after the end of its ticket, and no free one', () => {
    const until = world.now() + 2 * minute; const ticket = (seat: number) => service.ticket(room, seat, { until });
    const one = service.enter(ticket(1)); const second = ticket(2); one.cut(); world.advance(3 * minute);
    expect(state(service.enter(service.ticket(room, 1, { from: until - minute, until }), back(place(one).life)))).toBe('open');
    expect(state(service.enter(second))).toBe('4003 late');
  });

  it('should count the connections of a seat, for voice later (W29)', () => {
    const life: string[] = []; const counts: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const socket = service.enter(service.ticket(room), life[0] ? back(life[0]) : {}); life.push(place(socket).life);
      counts.push(place(socket).connection); socket.cut(); world.advance(10);
    }
    expect(counts).toEqual([1, 2, 3]); expect(new Set(life).size).toBe(1);
  });

  it('should decide in the turn of the first message: no room can end while a device enters (W17), no delay counts against it (W14)', () => {
    const one = service.enter(service.ticket(room));
    const link = { origin, closed: false, said: [] as string[], write(data: string | Uint8Array) {
      this.said.push(String(data)); return true;
    }, close(code: number) { this.closed = true; this.said.push(String(code)); } };
    let settled = 0;
    const listener = service.engine.attach(link, () => { settled += 1; });
    listener.message(Buffer.from(service.hello(service.ticket(room, 2))), false);
    expect(link.said).toEqual([expect.stringMatching(/^\{"seat":2/)]); expect(settled).toBe(1);
    service.engine.stop(); world.advance(10);
    expect(link.said.at(-1)).toBe('1001'); expect(state(one)).toBe('1001 moved');
  });
});
