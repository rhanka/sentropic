import { generateKeyPairSync } from 'node:crypto';
import { connectWith, type Connection, type ConnectOptions, type State } from '@sentropic/contracts/rooms';
import type { Clock } from '../../../src/rooms/clock.js';
import { createEngine, type Engine, type LinkListener } from '../../../src/rooms/engine.js';
import { createRules, type RulesAnswer, type RulesCall } from '../../../src/rooms/rules-process.js';
import type { StartRules } from '../../../src/rooms/runner.js';
import { signTicket, type RoomsApps } from '../../../src/rooms/ticket.js';
import { rules, source } from './script.js';

// A whole world in memory: one clock that only moves when a test says so, one drawn chance, networks, phones and the service.

export const origin = 'https://games.example';
const day = 86_400_000;

export class World implements Clock {
  private time = 1_800_000_000_000;
  private readonly timers: { readonly at: number; run: (() => void) | undefined }[] = [];
  private seed: number;
  constructor(seed = 1) { this.seed = seed; }
  now = (): number => this.time;
  mono = (): number => this.time - 1_700_000_000_000;
  after = (ms: number, run: () => void): (() => void) => {
    const timer = { at: this.time + Math.max(0, ms), run: run as (() => void) | undefined };
    let low = 0; let high = this.timers.length; // sorted; among equals, the first one asked comes first
    while (low < high) { const middle = (low + high) >> 1; if (this.timers[middle]!.at <= timer.at) low = middle + 1; else high = middle; }
    this.timers.splice(low, 0, timer);
    return () => { timer.run = undefined; };
  };
  /** Runs what is due, in order, until that time or until `done`. */
  advance(ms: number, done: () => boolean = () => false): boolean {
    const end = this.time + ms;
    while (!done()) {
      const next = this.timers[0];
      if (!next || next.at > end) { this.time = Math.max(this.time, end); return done(); }
      this.timers.shift();
      this.time = Math.max(this.time, next.at);
      next.run?.();
    }
    return true;
  }
  /** The program stops for a while: what was due runs once, late. */
  pause(ms: number): void { this.time += ms; }
  /** What still waits for its moment. */
  pending = (): number => this.timers.filter(({ run }) => run).length;
  random = (): number => { this.seed = (this.seed * 48_271) % 2_147_483_647; return this.seed / 2_147_483_647; };
  bytes = (length: number): Uint8Array => Uint8Array.from({ length }, () => Math.floor(this.random() * 256));
}

/** The rules in this very program, instead of a process; a test makes it silent, large or dead. */
export class LocalRules {
  starts = 0;
  resident = 50;
  /** The room whose next command never returns. */
  hang: (call: RulesCall) => boolean = () => false;
  greedy = 0;
  /** What each call takes, in ms. */
  each = 0;
  loads = true;
  end: () => void = () => undefined;
  rooms: () => number = () => 0;
  constructor(private readonly world: World) {}
  readonly start: StartRules = (events) => {
    this.starts += 1;
    const own = createRules(); let dead = false;
    this.rooms = own.rooms;
    const soon = (run: () => void): void => { this.world.after(0.05, () => { if (!dead) run(); }); };
    const stop = (): void => { if (!dead) { dead = true; this.world.after(0.05, events.ended); } };
    this.end = stop;
    soon(events.ready);
    return {
      stop,
      residentMb: () => this.resident,
      send: (calls) => soon(() => {
        const answers: RulesAnswer[] = [];
        const next = (): void => {
          const call = calls[answers.length];
          if (!call) { events.begins(0, this.greedy); events.answers(answers); return; }
          events.begins(call.op === 'load' ? 0 : call.room, this.greedy);
          if (this.hang(call) || !this.loads) return;
          answers.push(own.run(call));
          if (this.each > 0) this.world.after(this.each, () => { if (!dead) next(); }); else next();
        };
        next();
      }),
    };
  };
}

/** The network of one phone: what is sent takes `delay` ms, and nothing passes during a silence. */
export class Network {
  until = 0;
  constructor(readonly world: World, readonly delay = 15, readonly often = 0) {}
  silence(ms: number): void { this.until = this.world.now() + ms; }
  /** One direction of one connection. After a silence each connection starts again at its own moment, as TCP does. */
  pipe(again: number): (run: () => void) => void {
    const queue: { at: number; run: () => void }[] = []; let busy = false;
    const next = (): void => {
      if (busy || queue.length === 0) return;
      busy = true;
      const go = (): void => {
        const left = this.until - this.world.now();
        if (left > 0) { this.world.after(left + again, go); return; }
        queue.shift()?.run(); busy = false; next();
      };
      this.world.after(Math.max(0, queue[0]!.at - this.world.now()), go);
    };
    return (run) => { queue.push({ at: this.world.now() + this.delay, run }); next(); };
  }
}

const bytesOf = (data: string | Uint8Array): Uint8Array => (typeof data === 'string' ? Buffer.from(data) : Uint8Array.from(data));

/** One connection through a network, as `ws` and a browser make it. */
export class Socket {
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  binaryType = '';
  readonly texts: string[] = [];
  /** What the service has sent on it, as it was sent. */
  readonly got: Uint8Array[] = [];
  end: string | undefined;
  private readonly up: (run: () => void) => void;
  private readonly down: (run: () => void) => void;
  private listener: LinkListener | undefined;
  private left = false; // for the service
  private over = false; // for the phone

  constructor(net: Network, engine: () => Engine, from: string | undefined = origin) {
    const again = net.world.random() * 400;
    this.up = net.pipe(again); this.down = net.pipe(again);
    const told = (): void => { if (!this.left) { this.left = true; link.closed = true; this.listener?.closed(); } };
    const link = {
      origin: from, closed: false,
      write: (data: string | Uint8Array): boolean => {
        if (link.closed) return false;
        this.down(() => {
          if (this.over) return;
          if (typeof data === 'string') this.texts.push(data); else this.got.push(bytesOf(data));
          this.onmessage?.({ data: typeof data === 'string' ? data : bytesOf(data).buffer });
        });
        return true;
      },
      close: (code: number, reason: string): void => {
        if (link.closed) return;
        link.closed = true;
        this.down(() => { this.finish(code, reason); this.up(told); });
        net.world.after(2_000, told); // a peer that does not answer the closing
      },
    };
    this.gone = told;
    this.up(() => {
      this.listener = engine().attach(link);
      this.down(() => { if (this.over) return; if (net.world.random() < net.often) net.silence(400 + net.world.random() * 500); this.onopen?.(); });
    });
  }
  private readonly gone: () => void;
  private finish(code: number, reason: string): void { if (this.over) return; this.over = true; this.end = `${code} ${reason}`; this.onclose?.({ code, reason }); }
  /** What was sent before `close` still arrives. */
  send(data: string | Uint8Array): void { if (!this.over) { const copy = bytesOf(data); this.up(() => { if (!this.left) this.listener?.message(copy, typeof data !== 'string'); }); } }
  close(): void { this.over = true; this.up(this.gone); }
  /** The network breaks the connection. */
  cut(): void { this.up(this.gone); this.finish(1_006, ''); }
}

const pair = generateKeyPairSync('ed25519');
export const { privateKey } = pair;

export class Service {
  engine: Engine;
  readonly rules: LocalRules;
  readonly logs: string[] = [];
  readonly apps: RoomsApps;
  constructor(readonly world: World, apps?: RoomsApps) {
    this.rules = new LocalRules(world);
    this.apps = apps ?? { games: { origins: [origin], keys: [{ key: pair.publicKey, until: world.now() + 400 * day }], source, rules, rooms: 210 } };
    this.engine = this.make();
  }
  private make(): Engine { return createEngine({ apps: this.apps, clock: this.world, random: this.world.bytes, startRules: this.rules.start, log: (message) => { this.logs.push(message); } }); }
  restart(): void { this.engine.stop(); this.engine = this.make(); }

  room = (): string => Buffer.from(this.world.bytes(16)).toString('base64url');
  ticket(room: string, seat = 1, extra: object = {}): string {
    const from = this.world.now();
    return signTicket({ app: 'games', game: 'line', room, seats: 2, seat, serial: 1, from, until: from + 3_600_000, ...extra }, privateKey);
  }
  /** `connect`, on a network; `sockets` holds each of its connections. */
  connect(net: Network, ticket: string, options: Partial<ConnectOptions> = {}): Page { return new Page(this, net, ticket, options); }
  /** One connection by hand. It speaks once its network lets it. */
  by(net: Network, from?: string): Socket { return new Socket(net, () => this.engine, from); }
  hello(ticket: string, extra: object = {}): string { return JSON.stringify({ ticket, rules, device: Buffer.from(this.world.bytes(12)).toString('base64url'), take: true, ...extra }); }
  /** The same, already open and with its first message sent. */
  enter(ticket: string, extra: object = {}, from?: string): Socket {
    const socket = this.by(new Network(this.world, 1), from);
    this.world.advance(3); socket.send(this.hello(ticket, extra)); this.world.advance(10);
    return socket;
  }
}

/** One page of a browser that calls `connect`. */
export class Page {
  readonly channel: Connection;
  readonly sockets: Socket[] = [];
  readonly addresses: string[] = [];
  readonly said: string[] = [];
  readonly got: number[][] = [];
  constructor(service: Service, net: Network, ticket: string, options: Partial<ConnectOptions>) {
    const { world } = service;
    this.channel = connectWith({
      socket: (address) => { this.addresses.push(address); const socket = new Socket(net, () => service.engine); this.sockets.push(socket); return socket as unknown as WebSocket; },
      now: world.now, after: world.after, random: world.random, bytes: world.bytes, page: () => origin,
    })(ticket, { rules, ...options });
    this.channel.onState((state: State, end) => { this.said.push(end && end.code >= 4_000 ? `${state} ${end.code}` : state); });
    this.channel.receive((message) => { this.got.push([...message]); });
  }
  all = (): string => this.said.join(', ');
  cut(): void { this.sockets.at(-1)?.cut(); }
}
