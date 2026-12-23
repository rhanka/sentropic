import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RulesAnswer, RulesCall } from '../src/rooms/rules-process.js';
import { createRunner, forkRules, type RulesProcess, type Runner, type StartRules } from '../src/rooms/runner.js';
import { until } from './fixtures/rooms/real.js';
import { source } from './fixtures/rooms/script.js';
import { LocalRules, World } from './fixtures/rooms/world.js';

// Which room answers for the end of the rules process. The clock belongs to the test, with the process of this program first, then
// with a real one, whose calls really hang and really fill its memory.

const seed = new Uint8Array(16); const options = new Uint8Array(0);
const open = (room: number, game: string, saved?: Uint8Array): RulesCall => ({ op: 'open', room, game, seats: 2, seed, options, ...(saved ? { saved } : {}) });
const receive = (room: number, ...bytes: number[]): RulesCall => ({ op: 'receive', room, seat: 1, bytes: Uint8Array.from(bytes) });

let world: World; let runner: Runner; let lost: [culprit: number, hopeless: boolean][]; let logs: string[];
let answers: { call: RulesCall; answer: RulesAnswer }[];
let again: () => void;
const make = (startRules: StartRules, script = source): void => {
  runner = createRunner({ source: script, clock: world, startRules, log: (message) => { logs.push(message); }, onAnswer: (call, answer) => { answers.push({ call, answer }); }, onLost: (...how) => {
    lost.push(how); again();
  } });
};
beforeEach(() => { world = new World(); lost = []; logs = []; answers = []; again = () => undefined; });
afterEach(() => { runner.stop(); });
const answered = (op: RulesCall['op'], room: number): RulesAnswer | undefined => answers.find(({ call }) => call.op === op && (call as { room?: number }).room === room)?.answer;

describe('rooms: the watchdog, on the clock of the test', () => {
  let local: LocalRules;
  beforeEach(() => { local = new LocalRules(world); make(local.start); runner.call(open(1, 'line')); runner.call(open(2, 'echo')); world.advance(50); });

  it('should stop the process after more than 1 s in one call, and name its room', () => {
    local.hang = (call) => call.op === 'receive' && call.room === 2;
    runner.call(receive(1, 9)); runner.call(receive(2, 1)); world.advance(990); expect(lost).toEqual([]);
    world.advance(220); expect(lost).toEqual([[2, false]]); expect(logs).toEqual(['rules process ended, no answer, at fault: one room']);
  });

  it('should not take many short calls, together over 1 s, for one that never ends', () => {
    local.each = 90; for (let i = 0; i < 50; i += 1) runner.call(receive(2, i)); world.advance(10_000);
    expect(lost).toEqual([]); expect(answers).toHaveLength(52);
  });

  it('should not take a pause of the service for a silence of the rules', () => {
    local.each = 90; for (let i = 0; i < 20; i += 1) runner.call(receive(2, i));
    world.advance(100); world.pause(1_500); world.advance(5_000);
    expect(lost).toEqual([]); expect(answers).toHaveLength(22);
  });

  it('should blame nobody when the memory filled little by little, whoever was running (N3)', () => {
    local.each = 50; runner.call(receive(2, 1)); runner.call(receive(2, 1)); local.resident = 161; world.advance(110);
    expect(lost).toEqual([[0, false]]); expect(logs).toEqual(['rules process ended, memory, at fault: nobody']);
  });

  it('should blame the room that took most of the memory in one call, even if another one is running (W16)', () => {
    local.greedy = 1; runner.call(receive(2, 1)); local.resident = 161; world.advance(110);
    expect(lost).toEqual([[1, false]]);
  });

  it('should start again at once, then once per second after three ends in a minute, and count one minute only', () => {
    for (let i = 0; i < 3; i += 1) { local.end(); world.advance(20); } expect([local.starts, runner.restarts()]).toEqual([4, 3]);
    local.end(); world.advance(900); expect(local.starts).toBe(4); world.advance(200); expect([local.starts, runner.restarts()]).toEqual([5, 4]);
    world.advance(60_000); expect(runner.restarts()).toBe(0);
  });

  it('should keep the calls made while the process starts again, and their order', () => {
    again = () => { runner.call(open(3, 'echo')); runner.call(receive(3, 5)); }; local.end(); world.advance(20);
    expect(answered('receive', 3)?.sent).toEqual([['all', Uint8Array.of(1, 5)]]);
  });

  it('should give up on a script that never loads', () => {
    local.loads = false; local.end(); world.advance(30_000);
    expect(lost).toEqual([[0, false], [0, false], [0, false], [0, true]]);
    const { starts } = local; world.advance(120_000); expect(local.starts).toBe(starts); // it does not try for ever
  });

  it('should be loaded only by an answer without an error: no room is asked to a script that does not load', () => {
    runner.stop(); lost = []; logs = []; answers = []; local = new LocalRules(world); make(local.start, 'var rooms = (');
    runner.call(open(1, 'line')); runner.call(open(2, 'echo')); world.advance(120_000);
    expect(answers).toEqual([]); expect(lost).toEqual([[0, true]]); expect(local.starts).toBe(1);
    expect(logs).toEqual(['the script does not load: SyntaxError', 'rules process ended, load, at fault: nobody']);
  });

  it('should stop for good', () => {
    runner.stop(); world.advance(120_000); expect([local.starts, lost.length, world.pending()]).toEqual([1, 0, 0]);
  });
});

describe('rooms: a real rules process', () => {
  let child: RulesProcess; let begun: [number, number];
  const real: StartRules = (events) => { begun = [-1, 0]; child = forkRules({ ...events, begins: (...how) => { begun = how; events.begins(...how); } }); return child; };
  const openAll = async (): Promise<void> => {
    answers = []; runner.call(open(1, 'line')); runner.call(open(4, 'busy')); runner.call(open(5, 'leaky')); runner.call(open(6, 'loop'));
    runner.call(open(7, 'hungry'));
    await until(() => answered('open', 7));
  };
  beforeEach(async () => { make(real); await openAll(); });

  it('should run the rules under its walls and answer', () => {
    expect([...answered('open', 1)!.saved!]).toEqual([0, 0, 0, 0]); expect(child.residentMb()).toBeGreaterThan(10);
    expect(child.residentMb()).toBeLessThan(160);
  });

  it('should end an endless loop, name its room, and open the other room from its last state', async () => {
    runner.call(receive(6, 1)); await until(() => begun[0] === 6);
    world.advance(1_300); await until(() => lost.length); expect(lost).toEqual([[6, false]]);
    runner.call(open(1, 'line', Uint8Array.of(0, 0, 0, 0, 3, 3, 2))); answers = [];
    await until(() => answered('open', 1)); expect([...answered('open', 1)!.saved!]).toEqual([0, 0, 0, 0, 3, 3, 2]);
  });

  it('should name the room whose one call fills the memory; this program goes on', async () => {
    runner.call(receive(7, 1)); await until(() => lost.length); expect(lost).toEqual([[7, false]]);
  });

  it('should name the room that took 200 MB in one call while another one is running', async () => {
    runner.call(receive(5, 200)); for (let i = 0; i < 100; i += 1) runner.call(receive(4, 4));
    await until(() => begun[0] === 4 || lost.length); await until(() => { if (!lost.length) world.advance(100); return lost.length; });
    expect(lost).toEqual([[5, false]]);
  });

  it('should name nobody when one room has filled the memory in several calls and another one is running', async () => {
    for (let i = 0; i < 6; i += 1) { answers = []; runner.call(receive(5, 25)); await until(() => answered('receive', 5) ?? lost.length); }
    for (let i = 0; i < 100; i += 1) runner.call(receive(4, 4));
    await until(() => { if (!lost.length) world.advance(100); return lost.length; });
    expect(lost).toEqual([[0, false]]); expect(logs.at(-1)).toMatch(/^rules process ended, (memory|by itself), at fault: nobody$/);
  });

  it('should give up at once on a script that does not load', async () => {
    runner.stop(); lost = []; make(real, 'throw new Error("no")'); runner.call(open(1, 'line')); answers = [];
    await until(() => lost.length); expect(lost).toEqual([[0, true]]); expect(answers).toEqual([]);
  });

  it('should survive a method that is not finished and fails later (found in this lot)', async () => {
    runner.call(open(8, 'rejects')); runner.call(receive(8, 1)); runner.call(receive(1, 1, 3, 0, 0));
    await until(() => answered('receive', 1)); expect(answered('receive', 8)?.error).toBe('TypeError');
    answers = []; runner.call(receive(1, 9)); await until(() => answered('receive', 1)); expect(lost).toEqual([]);
  });
});
