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
