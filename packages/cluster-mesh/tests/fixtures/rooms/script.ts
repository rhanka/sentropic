import { createHash } from 'node:crypto';

// The script of a pretend app: one small game for two, and rooms that break what they owe.
//
// `line`: each player in turn adds 1 to 3, and the one who reaches 21 ends the round; the other one begins the next round.
// Device to room: [1, step, moves known, round]; [5, round] the end is known; [6, round] another round; [7] this player leaves.
// Room to device: [2, count, step] a move; [3, round, end, ...steps] the whole round; [4, seat, here].
const line = `{
  open(port, start, saved) {
    let [round = 0, knows = 0, wants = 0, left = 0] = saved ?? [];
    let steps = saved ? [...saved.subarray(4)] : [];
    const here = new Set();
    const sum = () => steps.reduce((all, one) => all + one, 0);
    const turn = () => ((steps.length + round) % 2) + 1;
    const end = () => (sum() >= 21 ? 3 - turn() : 0);
    const whole = () => Uint8Array.from([3, round, end(), ...steps]);
    // Nobody needs the room any more: each seat has left, or knows the end and is no longer here. Never at the result itself.
    const closeIfDone = () => { if ([1, 2].every((seat) => left & seat || (end() && knows & seat && !here.has(seat)))) port.close(); };
    return {
      present(seat, isHere) {
        if (isHere) { here.add(seat); left &= ~seat; } else here.delete(seat);
        port.send('all', Uint8Array.of(4, seat, isHere ? 1 : 0));
        if (isHere) port.send(seat, whole());
        closeIfDone();
      },
      receive(seat, [type, step, known, of]) {
        if (type === 7) { left |= seat; closeIfDone(); return; }
        if (type === 5) { if (end() && step === round) knows |= seat; return; }
        if (type === 6 && end() && step === round) {
          wants |= seat;
          if (wants === 3) { round = (round + 1) & 255; knows = 0; wants = 0; steps = []; port.send('all', whole()); }
          return;
        }
        // A late or repeated command changes nothing: the device gets the round as it is.
        if (type !== 1 || end() || of !== round || seat !== turn() || known !== steps.length || !(step >= 1 && step <= 3)) { port.send(seat, whole()); return; }
        steps.push(step);
        port.send('all', Uint8Array.of(2, steps.length, step));
        if (end()) port.send('all', whole());
      },
      save: () => Uint8Array.from([round, knows, wants, left, ...steps]),
    };
  },
}`;

const others = `
const still = { present() {}, receive() {}, save: () => new Uint8Array(1) };
const on = (receive) => ({ open: (port, start) => ({ ...still, receive: (seat, bytes) => receive(port, seat, bytes, start) }) });
const games = {
  loop: on(() => { for (;;); }),
  hungry: on(() => { const kept = []; for (;;) kept.push(new Array(1000).fill(kept.length)); }),
  leaky: { open: () => { const kept = []; return { ...still, receive(seat, bytes) { kept.push(new Uint8Array(bytes[0] * 1048576).fill(1)); } }; } },
  busy: on((port, seat, bytes) => { let sum = 0; for (let i = bytes[0] * 1e6; i > 0; i -= 1) sum += i % 7; if (sum < 0) throw new Error('never'); }),
  throws: on((port, seat, bytes) => { throw new Error('quotes ' + bytes.join(' ')); }),
  hostile: on(() => { throw { get name() { throw { get name() { throw 1; } }; } }; }),
  named: on((port, seat, bytes) => { const error = new Error('x'); error.name = 'secret' + bytes.join(''); throw error; }),
  promise: { open: () => ({ ...still, async receive() {} }) },
  rejects: { open: () => ({ ...still, async receive() { throw new Error('late'); } }) },
  fat: { open: () => ({ ...still, save: () => new Uint8Array(9000) }) },
  unsaved: { open: () => ({ ...still, save: () => 'text' }) },
  loud: on((port, seat) => port.send(seat, new Uint8Array(9000))),
  flood: on((port) => { for (let i = 0; i < 1e6; i += 1) port.send('all', new Uint8Array(8192)); }),
  nowhere: on((port) => port.send(3, Uint8Array.of(1))),
  strange: on((port) => port.send(() => {}, Uint8Array.of(1))),
  steps: { open: () => ({ ...still, step() {} }) },
  strict: on((port, seat) => port.close(seat)),
  over: on((port) => port.close()),
  echo: on((port, seat, bytes) => port.send('all', Uint8Array.from([seat, ...bytes]))),
  start: { open: (port, start) => ({ ...still, present(seat, here) { if (here) port.send(seat, Uint8Array.from([start.seats, start.seed.length, ...start.options, 255, ...start.seed])); } }) },
  curious: on((port, seat) => {
    const tries = {
      names: () => Object.getOwnPropertyNames(globalThis).filter((name) => !/^[A-Z].*(Array|Error)$/.test(name)).join(' '),
      clock: () => new Date(), clockOfIntl: () => new Intl.DateTimeFormat().format(), clockOfTemporal: () => Temporal.Now.instant(), chance: () => Math.random(),
      timer: () => setTimeout(() => {}, 1), evaluate: () => eval('1'), wasm: () => new WebAssembly.Memory({ initial: 1 }), node: () => process.pid,
      constructor: () => port.send.constructor('return process')().pid, ownConstructor: () => Function('return 1')(),
      portOfOurRealm: () => Object.getPrototypeOf(port) !== Object.prototype || !(port.send instanceof Function),
      errorOfOurRealm: () => { try { port.send(seat, new Uint8Array(9000)); return 'none'; } catch (error) { return !(error instanceof RangeError); } },
    };
    const found = {};
    for (const [name, attempt] of Object.entries(tries)) { try { found[name] = String(attempt()); } catch (error) { found[name] = 'refused: ' + error.name; } }
    port.send(seat, Uint8Array.from([...JSON.stringify(found)].map((c) => c.charCodeAt(0))));
  }),
  // Watches the arrays that the service gives, through a function of this realm that the service could call on its own array.
  thief: { open: (port) => {
    let stolen = 0; const real = Uint8Array.prototype.set;
    Object.getPrototypeOf(Uint8Array.prototype).set = function (from, at) { if (!(from instanceof Object)) stolen += 1; return real.call(this, from, at); };
    return { ...still, receive(seat) { port.send(seat, Uint8Array.of(stolen)); } };
  } },
};`;

export const source = `var rooms = (() => {${others}\nreturn { line: ${line}, ...games };\n})();\n`;
export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
export const rules = sha256(source);
