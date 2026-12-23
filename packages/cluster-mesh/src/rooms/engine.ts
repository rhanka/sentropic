import { ends, type Hello, type Place } from '@sentropic/contracts/rooms';
import type { Clock } from './clock.js';
import type { RulesAnswer, RulesCall } from './rules-process.js';
import { createRunner, runnerLimits, type Runner, type StartRules } from './runner.js';
import { checkApps, readTicket, type RoomsApps, type SignedTicket } from './ticket.js';

// Rooms, seats and limits, in the memory of one node. It knows neither HTTP, nor WebSocket, nor the rules, and never reads a
// message of the app. No answer and no log names a ticket, a room, an address or a device.

export const limits = {
  helloMs: 5_000, helloBytes: 4_096, messagesPerSecond: 60, bytesPerSecond: 16_384, waitingPerRoom: 480, skewMs: 300_000,
  emptyMs: 600_000, idleMs: 3_600_000, roomMs: 43_200_000, suspectMs: 600_000,
} as const;

/** One open connection, whatever carries it. */
export interface Link {
  readonly origin: string | undefined;
  readonly closed: boolean;
  write(data: string | Uint8Array): boolean;
  close(code: number, reason: string): void;
}
export interface LinkListener { message(data: Uint8Array, binary: boolean): void; closed(): void }

interface Seat { serial: number; connection: number; newest: number; device: string; link: Link | undefined }
interface Room {
  readonly id: string; readonly ticket: SignedTicket; readonly rules: string; readonly seed: Uint8Array; readonly life: string;
  readonly seats: Map<number, Seat>;
  /** Another one each time the rules process opens it again: answers to the former one count for nothing. */
  number: number;
  /** Commands that the rules have not answered yet. */
  waiting: number;
  caught: number;
  saved: Uint8Array | undefined;
  stopTime: () => void; stopIdle: () => void; stopEmpty: () => void;
}

export interface EngineOptions {
  readonly apps: RoomsApps;
  readonly clock: Clock;
  readonly random: (length: number) => Uint8Array;
  readonly startRules: StartRules;
  readonly log: (message: string) => void;
}
export interface Engine {
  /** `settled` once the connection has shown its ticket, or has ended. */
  attach(link: Link, settled?: () => void): LinkListener;
  measures(): { readonly rooms: number; readonly processes: number };
  /** Ends every room; the devices come back, and learn it from the next service. */
  stop(): void;
}

const nothing = (): void => undefined;
const text = (bytes: Uint8Array): string => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');

export function createEngine({ apps, clock, random, startRules, log }: EngineOptions): Engine {
  checkApps(apps);
  const rooms = new Map<string, Room>();
  const numbered = new Map<number, Room>();
  const runners = new Map<string, Runner>();
  let numbers = 0; let arrivals = 0; let stopping = false;

  const roomsOf = (app: string): Room[] => [...rooms.values()].filter(({ ticket }) => ticket.app === app);
  function runnerOf(app: string): Runner {
    const known = runners.get(app);
    if (known) return known;
    const runner = createRunner({
      source: apps[app]!.source, clock, startRules, log,
      onAnswer(call, answer) { const room = call.op === 'load' ? undefined : numbered.get(call.room); if (room) after(room, call, answer); },
      // A room at fault goes on once; the second time in 10 minutes ends it. The others go on from their last state.
      onLost(culprit, hopeless) {
        for (const room of roomsOf(app)) {
          const caught = room.number === culprit;
          if (hopeless || (caught && clock.mono() - room.caught < limits.suspectMs)) { end(room, 'failed'); continue; }
          if (caught) room.caught = clock.mono();
          begin(room);
        }
        if (hopeless) runners.delete(app); // it has stopped; the next room tries again
      },
    });
    runners.set(app, runner);
    return runner;
  }
  const call = (room: Room, request: RulesCall): void => runnerOf(room.ticket.app).call(request);

  /** Opens the room in the rules process: a new one, or the same one from its last state. */
  function begin(room: Room): void {
    numbered.delete(room.number);
    room.number = numbers += 1; room.waiting = 0;
    numbered.set(room.number, room);
    const { ticket: { game, seats, options }, seed, saved, number } = room;
    call(room, { op: 'open', room: number, game, seats, seed, options: Buffer.from(options, 'base64url'), ...(saved ? { saved } : {}) });
    for (const [seat, { link }] of room.seats) if (link) call(room, { op: 'present', room: number, seat, here: true });
  }

  function after(room: Room, asked: RulesCall, { sent = [], saved, error }: RulesAnswer): void {
    if (asked.op === 'receive') room.waiting -= 1;
    if (error !== undefined) { log(`room ended by an error of its rules: ${error}`); end(room, 'failed'); return; }
    if (saved) room.saved = saved;
    for (const [to, bytes] of sent) {
      if (to === 'room') { end(room, 'done'); return; }
      for (const [seat, { link }] of room.seats) if (link && (to === 'all' || to === seat)) { if (bytes) link.write(bytes); else link.close(ends.dismissed, 'dismissed'); }
    }
  }

  function end(room: Room, why: 'done' | 'failed' | 'over' | 'moved', reason: string = why): void {
    if (rooms.get(room.id) !== room) return;
    rooms.delete(room.id); numbered.delete(room.number);
    room.stopTime(); room.stopIdle(); room.stopEmpty();
    call(room, { op: 'drop', room: room.number });
    for (const { link } of room.seats.values()) link?.close(ends[why], reason);
    log(`room closed: ${reason}`);
  }
  const awake = (room: Room): void => { room.stopIdle(); room.stopIdle = clock.after(limits.idleMs, () => end(room, 'over', 'idle')); };

  function open(id: string, ticket: SignedTicket): Room {
    const room: Room = {
      id, ticket, rules: apps[ticket.app]!.rules, seed: random(16), life: Buffer.from(random(9)).toString('base64url'), seats: new Map(),
      number: 0, waiting: 0, caught: -Infinity, saved: undefined, stopTime: nothing, stopIdle: nothing, stopEmpty: nothing,
    };
    rooms.set(id, room);
    room.stopTime = clock.after(limits.roomMs, () => end(room, 'over', 'time'));
    awake(room); begin(room);
    return room;
  }

  /** Decides at once, in the order of arrival: nothing can change while a device enters. */
  function enter(link: Link, first: string, arrived: number): { readonly room: Room; readonly number: number; readonly seat: Seat } | undefined {
    const refuse = (code: keyof typeof ends, reason: string = code): undefined => { link.close(ends[code], reason); return undefined; };
    let hello: Partial<Record<keyof Hello, unknown>> | null;
    try { hello = JSON.parse(first); } catch { return refuse('refused', 'ticket'); }
    const now = clock.now();
    const ticket = readTicket(hello?.ticket, apps, now);
    const device = hello?.device;
    if (!hello || !ticket || typeof device !== 'string' || !/^[\w-]{16}$/.test(device)) return refuse('refused', 'ticket');
    const app = apps[ticket.app]!;
    if (link.origin === undefined || !app.origins.includes(link.origin)) return refuse('refused', 'origin');
    if (ticket.from > now + limits.skewMs) return refuse('refused', 'early');
    if (hello.rules !== app.rules) return refuse('version', app.rules);

    const id = `${ticket.app}/${ticket.room}`;
    let room = rooms.get(id);
    if (!room) {
      // Nobody opens a room by coming back to one that has ended, or with a ticket that is no longer valid.
      if (hello.life !== undefined) return refuse('over');
      if (ticket.until <= now) return refuse('refused', 'late');
      if (stopping) return refuse('moved');
      if (roomsOf(ticket.app).length >= app.rooms || (runners.get(ticket.app)?.restarts() ?? 0) > runnerLimits.restartsPerMinute) return refuse('full');
      room = open(id, ticket);
    }
    if (hello.life !== undefined && String(hello.life).slice(0, 12) !== room.life) return refuse('over'); // then comes the name of the device
    if (room.ticket.game !== ticket.game || room.ticket.seats !== ticket.seats || room.ticket.options !== ticket.options) return refuse('refused', 'room');
    let seat = room.seats.get(ticket.seat);
    if (!seat && ticket.until <= now) return refuse('refused', 'late');
    if (seat && ticket.serial < seat.serial) return refuse('refused', 'serial');
    // The seat belongs to the device on which its player asked for it last; the others come back by themselves for nothing. And an
    // attempt that a device gave up can speak after its next one.
    if (seat && (arrived < seat.newest || (seat.device !== device && hello.take !== true))) return refuse('replaced');
    if (!seat) { seat = { serial: 0, connection: 0, newest: 0, device, link: undefined }; room.seats.set(ticket.seat, seat); }
    const before = seat.link;
    seat.serial = ticket.serial; seat.connection += 1; seat.newest = arrived; seat.device = device; seat.link = link;
    before?.close(ends.replaced, 'replaced');
    room.stopEmpty();
    link.write(JSON.stringify({ seat: ticket.seat, life: room.life + device, connection: seat.connection } satisfies Place));
    call(room, { op: 'present', room: room.number, seat: ticket.seat, here: true });
    return { room, number: ticket.seat, seat };
  }

  return {
    attach(link, settled = nothing) {
      const arrived = arrivals += 1;
      let place: ReturnType<typeof enter>;
      let asked = false;
      // What came in the last second, whichever it is: never more than the limit, so 60 at most.
      const recent: { readonly at: number; readonly size: number }[] = []; let size = 0;
      const stopHello = clock.after(limits.helloMs, () => link.close(ends.slow, 'slow'));
      return {
        message(data, binary) {
          if (link.closed || (place && place.seat.link !== link)) return; // closed or replaced: what still arrives counts for nothing
          const at = clock.mono();
          while (recent[0] && at - recent[0].at >= 1_000) size -= recent.shift()!.size;
          recent.push({ at, size: data.length }); size += data.length;
          if (recent.length > limits.messagesPerSecond || size > limits.bytesPerSecond) { link.close(ends.limit, 'limit'); return; }
          if (!asked) {
            asked = true; stopHello();
            if (binary || data.length > limits.helloBytes) link.close(ends.refused, 'ticket'); else place = enter(link, text(data), arrived);
            settled();
          } else if (!binary) link.write(text(data) === '?' ? '!' : 'unknown'); // text belongs to the service: a sign of life today, voice later
          else if (place && data.length > 0) {
            const { room, number } = place;
            if (room.waiting >= limits.waitingPerRoom) { link.close(ends.slow, 'slow'); return; } // the rules do not follow
            room.waiting += 1; awake(room);
            call(room, { op: 'receive', room: room.number, seat: number, bytes: data });
          }
        },
        closed() {
          stopHello(); settled();
          if (!place || place.seat.link !== link) return; // replaced: the seat is still held
          const { room, number } = place;
          place.seat.link = undefined;
          if (rooms.get(room.id) !== room) return;
          call(room, { op: 'present', room: room.number, seat: number, here: false });
          if (![...room.seats.values()].some((other) => other.link)) room.stopEmpty = clock.after(limits.emptyMs, () => end(room, 'over', 'empty'));
        },
      };
    },
    measures: () => ({ rooms: rooms.size, processes: runners.size }),
    stop() {
      stopping = true;
      for (const room of [...rooms.values()]) end(room, 'moved');
      for (const runner of runners.values()) runner.stop();
      runners.clear();
    },
  };
}
