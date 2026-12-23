import { writeSync } from 'node:fs';
import { types } from 'node:util';
import v8 from 'node:v8';
import vm from 'node:vm';

// The rules process. It gets a script and numbered rooms; never a person, an address, a ticket, a key or a socket.
// The realm keeps the rules repeatable and catches mistakes. It is not a wall: the wall is this process, which has no file,
// no network and no other program (`forkRules` in runner.ts), and which is killed from outside when it is too slow or too large.
// This file imports only what Node has: the process may read nothing else.

export type RulesCall =
  | { readonly op: 'load'; readonly source: string }
  | { readonly op: 'open'; readonly room: number; readonly game: string; readonly seats: number; readonly seed: Uint8Array; readonly options: Uint8Array; readonly saved?: Uint8Array }
  | { readonly op: 'present'; readonly room: number; readonly seat: number; readonly here: boolean }
  | { readonly op: 'receive'; readonly room: number; readonly seat: number; readonly bytes: Uint8Array }
  | { readonly op: 'drop'; readonly room: number };
/** To one seat, to all, or about the room; without bytes, it closes. */
export type RulesMessage = readonly [to: number | 'all' | 'room', bytes?: Uint8Array];
export interface RulesAnswer { readonly sent?: readonly RulesMessage[]; readonly saved?: Uint8Array; readonly error?: string }

interface RealmRoom { present(seat: number, here: boolean): unknown; receive(seat: number, bytes: Uint8Array): unknown; save(): unknown; step?: unknown }
interface Entry { readonly room: RealmRoom; readonly out: unknown[][] }
interface Realm {
  bytes(length: number): Uint8Array;
  open(code: unknown, seats: number, seed: Uint8Array, options: Uint8Array, saved: Uint8Array | undefined): Entry;
}

const maxBytes = 8_192;
/** A list of what stays, not of what goes: `Intl` and `Temporal` tell the time as well as `Date`, and Node will add others. */
const kept = 'Object Function Array Number parseFloat parseInt Infinity NaN undefined Boolean String Symbol RegExp globalThis JSON Math BigInt '
  + 'Error AggregateError EvalError RangeError ReferenceError SyntaxError TypeError URIError isFinite isNaN Map Set WeakMap WeakSet Iterator Proxy Reflect '
  + 'ArrayBuffer DataView Uint8Array Int8Array Uint16Array Int16Array Uint32Array Int32Array BigUint64Array BigInt64Array Uint8ClampedArray Float32Array Float64Array';
// Everything that a script can touch is made in here, so that nothing of ours can be reached from it. One call may send 1 MiB in all.
const makeRealm = `(() => {
  const kept = new Set('${kept}'.split(' '));
  for (const name of Object.getOwnPropertyNames(globalThis)) if (!kept.has(name)) delete globalThis[name];
  Math.random = () => { throw new Error('no chance of its own'); };
  const Bytes = Uint8Array; const Wrong = RangeError; const freeze = Object.freeze; const whole = Number.isInteger;
  const portTo = (out, seats) => {
    let total = 0;
    const check = (seat) => { if (!whole(seat) || seat < 1 || seat > seats) throw new Wrong('a seat of the room'); };
    return freeze({
      send(seat, message) {
        if (seat !== 'all') check(seat);
        if (!(message instanceof Bytes) || message.length < 1 || message.length > ${maxBytes}) throw new Wrong('1 to ${maxBytes} bytes');
        if (out.length === 0) total = 0;
        total += message.length + 64;
        if (total > 1048576) throw new Wrong('1 MiB in one call');
        out[out.length] = [seat, new Bytes(message)];
      },
      close(seat) { if (seat !== undefined) check(seat); out[out.length] = [seat === undefined ? 'room' : seat]; },
    });
  };
  return {
    bytes: (length) => new Bytes(length),
    open(code, seats, seed, options, saved) { const out = []; return { out, room: code.open(portTo(out, seats), freeze({ seats, seed, options }), saved) }; },
  };
})()`;

const sizeOf = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')?.get as (this: unknown) => number;
/** Bytes come out as a copy of ours, once their size is known, without calling anything of the script. */
function outOf(bytes: unknown): Uint8Array {
  if (!types.isUint8Array(bytes)) throw new TypeError('bytes');
  const size = sizeOf.call(bytes);
  if (size > maxBytes) throw new RangeError('size');
  const own = new Uint8Array(size);
  own.set(bytes);
  return own;
}
function seatOf(to: unknown): number | 'all' | 'room' {
  if (to === 'all' || to === 'room' || (typeof to === 'number' && Number.isInteger(to) && to >= 1 && to <= 8)) return to;
  throw new TypeError('seat');
}
/** Every method has finished when it returns. */
function finished(value: unknown): void {
  if (typeof (value as { then?: unknown } | null | undefined)?.then === 'function') throw new TypeError('a promise');
}
const errors = ['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError'];
/** Only a name of this list leaves: the script writes the text of its errors, and could quote a message. */
function nameOf(error: unknown): string {
  try { const { name } = error as Error; return errors.find((known) => known === name) ?? 'Error'; } catch { return 'Error'; }
}

export interface Rules { run(call: RulesCall): RulesAnswer; rooms(): number }

export function createRules(): Rules {
  const context = vm.createContext(Object.create(null) as object, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  const realm = vm.runInContext(makeRealm, context) as Realm;
  const rooms = new Map<number, Entry>();
  let codes: Record<string, unknown> = {};

  /** One byte after the other: a function such as `set` belongs to the script, and would show it our own array. */
  const into = (bytes: Uint8Array): Uint8Array => {
    const own = realm.bytes(bytes.length);
    for (let i = 0; i < bytes.length; i += 1) own[i] = bytes[i]!;
    return own;
  };

  function work(call: RulesCall): RulesAnswer {
    if (call.op === 'load') { codes = new vm.Script(`${call.source}\n;rooms`, { filename: 'rooms.js' }).runInContext(context) as Record<string, unknown>; return {}; }
    if (call.op === 'drop') { rooms.delete(call.room); return {}; }
    if (call.op === 'open') {
      if (!Object.hasOwn(codes, call.game)) throw new TypeError('no such game');
      const opened = realm.open(codes[call.game], call.seats, into(call.seed), into(call.options), call.saved && into(call.saved));
      finished(opened.room);
      if (opened.room.step !== undefined) throw new TypeError('steps come with a later delivery');
      rooms.set(call.room, opened);
    }
    const entry = rooms.get(call.room);
    if (!entry) return {};
    const { room, out } = entry;
    if (call.op === 'present') finished(room.present(call.seat, call.here));
    if (call.op === 'receive') finished(room.receive(call.seat, into(call.bytes)));
    const saved = outOf(room.save());
    const sent: RulesMessage[] = [];
    for (let i = 0; i < out.length; i += 1) { const [to, bytes] = out[i]!; sent.push(bytes === undefined ? [seatOf(to)] : [seatOf(to), outOf(bytes)]); }
    out.length = 0;
    return { sent, saved };
  }

  return {
    rooms: () => rooms.size,
    run(call) {
      try { return work(call); } catch (error) { if (call.op !== 'load') rooms.delete(call.room); return { error: nameOf(error) }; }
    },
  };
}

function main(send: (message: unknown) => void): void {
  const rules = createRules();
  // Two rooms, on a pipe that the other side can still read once this process has ended: the one whose call begins (0: none), and
  // the one at fault if the memory runs out from now on. At fault: the room during whose call the memory in use grew by more than
  // half of what the process may have. Nobody if it grew little by little: the call that runs at the end is only the last one.
  const mark = new Uint32Array(2);
  const half = 32 * 1_048_576;
  let before = Infinity;
  let greedy = 0;
  const begins = (room: number): void => {
    const { used_heap_size: heap, external_memory: outside } = v8.getHeapStatistics();
    const now = heap + outside;
    if (now - before > half) greedy = mark[0]!; else if (now < half) greedy = 0;
    before = now; mark[0] = room; mark[1] = greedy || (now < half ? room : 0);
    writeSync(1, mark);
  };
  process.on('message', (calls: readonly RulesCall[]) => {
    const answers = calls.map((call) => { begins(call.op === 'load' ? 0 : call.room); return rules.run(call); });
    begins(0);
    send(answers);
  });
  process.on('unhandledRejection', () => undefined); // an `async` method that throws: its room is already closed, the others go on
  process.on('disconnect', () => process.exit(0));
  send('ready');
}

if (process.argv[2] === 'rooms-rules' && process.send) main(process.send.bind(process));
