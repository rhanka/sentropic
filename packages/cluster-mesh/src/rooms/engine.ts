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

  return {
    measures: () => ({ rooms: rooms.size, processes: runners.size }),
    stop() {
      stopping = true;
      for (const room of [...rooms.values()]) end(room, 'moved');
      for (const runner of runners.values()) runner.stop();
      runners.clear();
    },
  };
}
