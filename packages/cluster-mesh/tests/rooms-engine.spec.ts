import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { limits } from '../src/rooms/engine.js';
import { signTicket } from '../src/rooms/ticket.js';
import { rules, sha256, source } from './fixtures/rooms/script.js';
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

describe('rooms: the limits', () => {
  it('should accept 60 messages in one second and close at the next one, then ignore what still arrives (W20)', () => {
    const one = service.enter(service.ticket(room, 1, { game: 'echo' })); const two = service.enter(service.ticket(room, 2, { game: 'echo' }));
    world.advance(1_000);
    for (let i = 0; i < 60; i += 1) one.send(Uint8Array.of(i)); world.advance(20);
    expect(state(one)).toBe('open'); expect(two.got).toHaveLength(60);
    world.advance(1_000);
    for (let i = 0; i < 80; i += 1) one.send(Uint8Array.of(i)); world.advance(20);
    expect(state(one)).toBe('4004 limit'); expect(two.got).toHaveLength(120); expect(state(two)).toBe('open');
  });

  const boundary = (): void => { world.advance(3_000 - (world.mono() % 1_000) - 100); };
  it.each([['60 messages', 60, 1], ['16,384 bytes', 2, 8_192]])('should count %s in any second, and not in those of the clock', (_what, count, size) => {
    const one = service.enter(service.ticket(room)); boundary();
    for (let i = 0; i < count; i += 1) one.send(new Uint8Array(size));
    world.advance(200); expect(state(one)).toBe('open'); // the next second of the clock has begun
    one.send(new Uint8Array(size)); world.advance(10); expect(state(one)).toBe('4004 limit');
  });

  it('should accept as much again once a whole second has passed', () => {
    const one = service.enter(service.ticket(room, 1, { game: 'echo' })); boundary();
    for (let round = 0; round < 3; round += 1) { for (let i = 0; i < 60; i += 1) one.send(Uint8Array.of(i)); world.advance(1_000); }
    expect(state(one)).toBe('open'); expect(one.got).toHaveLength(180);
  });

  it('should count bytes too, and texts', () => {
    const one = service.enter(service.ticket(room)); world.advance(1_000);
    one.send(new Uint8Array(8_192)); one.send(new Uint8Array(8_192)); world.advance(10); expect(state(one)).toBe('open');
    one.send('?'); world.advance(10); expect(state(one)).toBe('4004 limit');
  });

  it('should send back a device when the rules do not follow, without losing its room', () => {
    const one = service.enter(service.ticket(room, 1, { game: 'echo' })); service.rules.each = 400; let sent = 0;
    while (state(one) === 'open' && sent < 1_000) { one.send(Uint8Array.of(1)); sent += 1; world.advance(20); }
    expect(state(one)).toBe('4012 slow'); expect(sent).toBeGreaterThan(limits.waitingPerRoom); expect(sent).toBeLessThan(limits.waitingPerRoom + 40);
    expect(service.engine.measures().rooms).toBe(1); expect(service.rules.starts).toBe(1);
  });

  it('should end a room after 10 minutes without anyone, one hour without a message, 12 hours in any case', () => {
    const ends = (step: number, act: (socket: Socket) => void): [string, number] => {
      const from = world.now(); const socket = service.enter(service.ticket(service.room())); act(socket);
      while (service.engine.measures().rooms === 1 && world.now() - from < 13 * hour) { world.advance(step); if (state(socket) === 'open') act(socket); }
      return [service.logs.at(-1) ?? '', Math.floor((world.now() - from) / minute)];
    };
    expect(ends(minute / 2, (socket) => socket.cut())).toEqual(['room closed: empty', 10]);
    expect(ends(minute / 2, () => undefined)).toEqual(['room closed: idle', 60]);
    expect(ends(minute, (socket) => socket.send(Uint8Array.of(9)))).toEqual(['room closed: time', 720]);
  });

  it('should not end a room for its emptiness once somebody is back', () => {
    const one = service.enter(service.ticket(room)); one.cut(); world.advance(9 * minute);
    const again = service.enter(service.ticket(room), back(place(one).life)); world.advance(9 * minute);
    expect(state(again)).toBe('open');
  });
});

describe('rooms: the end of a room', () => {
  it('should show the last move to a player who was cut before it, then say that the round is over (W19)', () => {
    const one = service.enter(service.ticket(room)); const two = service.enter(service.ticket(room, 2)); const life = place(two).life;
    for (let i = 0; i < 6; i += 1) say(i % 2 ? two : one, 1, 3, i, 0);
    two.cut(); world.advance(10); say(one, 1, 3, 6, 0);
    expect(last(one)).toBe('3 0 1 3 3 3 3 3 3 3');
    say(one, 5, 0); one.cut(); world.advance(10);
    const again = service.enter(service.ticket(room, 2), back(life));
    expect(last(again)).toBe('3 0 1 3 3 3 3 3 3 3');
    say(again, 5, 0); expect(state(again)).toBe('open'); // it looks at the result
    again.cut(); world.advance(10);
    expect(state(service.enter(service.ticket(room), back(place(one).life)))).toBe('4006 over');
    expect(service.engine.measures().rooms).toBe(0); // coming back opens nothing
    expect(state(service.enter(service.ticket(room)))).toBe('open'); // the same link, to play again
  });

  it('should close a room, or one seat, when the rules ask for it', () => {
    const one = service.enter(service.ticket(room, 1, { game: 'strict' })); const two = service.enter(service.ticket(room, 2, { game: 'strict' }));
    say(one, 1); expect([state(one), state(two)]).toEqual(['4007 dismissed', 'open']);
    const other = service.enter(service.ticket(service.room(), 1, { game: 'over' })); say(other, 1); expect(state(other)).toBe('4000 done');
  });

  it('should tell a device that comes back after a restart that its round is over', () => {
    const page = service.connect(new Network(world), service.ticket(room), { take: true }); world.advance(100);
    service.restart(); world.advance(5_000);
    expect(page.all()).toBe('open, lost, closed 4006');
  });

  it.each(['throws', 'hostile', 'named', 'promise', 'fat', 'unsaved', 'loud', 'flood',
    'nowhere', 'strange', 'steps', 'absent', 'constructor'])('should end only the room that breaks what it owes: %s (W09)', (game) => {
    const good = service.enter(service.ticket(room)); const bad = service.enter(service.ticket(service.room(), 1, { game }));
    if (state(bad) === 'open') say(bad, 7);
    world.advance(50);
    expect(state(bad)).toBe('4001 failed');
    say(good, 1, 3, 0, 0); expect(last(good)).toBe('2 1 3');
    expect(service.engine.measures().rooms).toBe(1); expect(service.rules.starts).toBe(1);
    // One of the usual names at most: the text of the error belongs to the script (section 7 of the design).
    expect(service.logs.filter((line) => !/^(room closed: failed|room ended by an error of its rules: (Type|Range)?Error)$/.test(line))).toEqual([]);
  });

  it('should give the rules their number of seats, 16 drawn bytes and the options, and never show the seed', () => {
    const one = service.enter(service.ticket(room, 1, { game: 'start', seats: 3, options: 'BwgJ' }));
    expect([...one.got[0] ?? []].slice(0, 6)).toEqual([3, 16, 7, 8, 9, 255]); // this script sends it on purpose
    const seed = [...one.got[0] ?? []].slice(6).join(); const other = service.enter(service.ticket(service.room(), 1, { game: 'start' }));
    expect([...other.got[0] ?? []].slice(3).join()).not.toBe(seed);
  });
});

describe('rooms: the end of the rules process', () => {
  let bad: Socket; let good: Socket;
  beforeEach(() => {
    good = service.enter(service.ticket(room)); say(good, 1, 3, 0, 0);
    bad = service.enter(service.ticket(service.room(), 1, { game: 'echo' }));
    service.rules.hang = ({ op, ...call }) => op === 'receive' && (call as { bytes: Uint8Array }).bytes[0] === 66;
  });
  const hang = (): void => { say(bad, 66); world.advance(1_300); };

  it('should go on with a room that hangs once, and end it the second time in ten minutes', () => {
    hang(); expect([state(bad), state(good), service.rules.starts]).toEqual(['open', 'open', 2]);
    expect(last(good)).toBe('3 0 0 3'); // the whole state again, from its last save
    hang(); expect([state(bad), state(good), service.rules.starts]).toEqual(['4001 failed', 'open', 3]);
    const two = service.enter(service.ticket(room, 2)); say(two, 1, 2, 1, 0); expect(last(good)).toBe('2 2 2');
  });

  it('should forget the first fault after ten minutes', () => {
    hang(); for (let i = 0; i < 11; i += 1) { say(bad, 1); world.advance(minute); }
    hang(); expect(state(bad)).toBe('open');
  });

  it('should end no room when the memory filled little by little, however often (N3)', () => {
    for (let i = 0; i < 3; i += 1) {
      service.rules.each = 50; service.rules.resident = 161; say(bad, 1); world.advance(200);
      service.rules.each = 0; service.rules.resident = 50; world.advance(2_000);
    }
    expect([state(bad), state(good)]).toEqual(['open', 'open']); expect(service.rules.starts).toBeGreaterThan(3);
  });

  it('should open no new room for a while after four ends in a minute, and keep the others (W16)', () => {
    for (let i = 0; i < 4; i += 1) { service.rules.end(); world.advance(1_100); }
    expect(state(service.enter(service.ticket(service.room())))).toBe('4010 full'); expect(state(good)).toBe('open');
    world.advance(minute); expect(state(service.enter(service.ticket(service.room())))).toBe('open');
  });

  it('should end at once the rooms of a script that does not load, and start nothing for it until the next room', () => {
    const script = 'var rooms = ('; const own = sha256(script);
    const broken = new Service(world, { games: { ...service.apps.games!, source: script, rules: own } });
    const enter = (): Socket => broken.enter(broken.ticket(broken.room()), { rules: own });
    const [one, two] = [enter(), enter()]; world.advance(minute);
    expect([state(one), state(two)]).toEqual(['4001 failed', '4001 failed']);
    expect(broken.logs.filter((line) => line.startsWith('the script does not load'))).toHaveLength(broken.rules.starts);
    expect(broken.logs.join()).not.toContain('error of its rules'); expect(broken.rules.starts).toBeLessThan(3);
    const starts = broken.rules.starts; world.advance(minute); expect(broken.rules.starts).toBe(starts);
    expect(broken.engine.measures()).toEqual({ rooms: 0, processes: 0 });
    const next = enter(); world.advance(100); expect(state(next)).toBe('4001 failed'); expect(broken.rules.starts).toBe(starts + 1);
  });

  it('should end the rooms of a script that no longer loads', () => {
    service.rules.loads = false; service.rules.end(); world.advance(minute);
    expect([state(bad), state(good)]).toEqual(['4001 failed', '4001 failed']); expect(service.engine.measures().rooms).toBe(0);
  });
});
