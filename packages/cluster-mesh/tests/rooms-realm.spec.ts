import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { createRules, type RulesAnswer } from '../src/rooms/rules-process.js';
import { canConfine, confinement } from '../src/rooms/runner.js';
import { source } from './fixtures/rooms/script.js';

// What the script of an app can reach: in its realm, then in its process if it ever got out of the realm.

const seed = new Uint8Array(16); const options = new Uint8Array(0);
function loaded(script = source) {
  const rules = createRules(); expect(rules.run({ op: 'load', source: script })).toEqual({});
  const open = (room: number, game: string, saved?: Uint8Array): RulesAnswer => rules.run({ op: 'open', room, game, seats: 2, seed, options, ...(saved ? { saved } : {}) });
  const receive = (room: number, ...bytes: number[]): RulesAnswer => rules.run({ op: 'receive', room, seat: 1, bytes: Uint8Array.from(bytes) });
  return { rules, open, receive };
}
/** A script with one game, `it`. */
const only = (body: string) => { const one = loaded(`var rooms = { it: { open: (port, start, saved) => (${body}) } };`); return { ...one, answer: one.open(1, 'it') }; };

describe('rooms: the realm of the rules', () => {
  it('should offer no clock, chance, timer, module, environment or code made from text (W08)', () => {
    const { open, receive } = loaded(); open(1, 'curious');
    const found = JSON.parse(Buffer.from(receive(1, 1).sent![0]![1]!).toString()) as Record<string, string>;
    const { names, portOfOurRealm, errorOfOurRealm, ...tries } = found;
    expect(names!.split(' ').sort()).toEqual(['Array', 'ArrayBuffer', 'BigInt', 'Boolean', 'DataView', 'Error', 'Function', 'Infinity', 'Iterator',
      'JSON', 'Map', 'Math', 'NaN', 'Number', 'Object', 'Proxy', 'Reflect', 'RegExp', 'Set', 'String', 'Symbol',
      'WeakMap', 'WeakSet', 'globalThis', 'isFinite', 'isNaN', 'parseFloat', 'parseInt', 'rooms', 'undefined'].filter((name) => !/^[A-Z].*(Array|Error)$/.test(name)).sort());
    expect(Object.keys(tries)).toHaveLength(10);
    for (const [name, result] of Object.entries(tries)) expect(result, name).toMatch(/^refused: /);
    expect([portOfOurRealm, errorOfOurRealm]).toEqual(['false', 'false']);
  });

  it('should show no array of the service to a script that watches them, and stay out of its own prototypes', () => {
    const { open, receive } = loaded(); open(1, 'thief', Uint8Array.of(1, 2, 3));
    expect([...receive(1, 9, 9).sent![0]![1]!]).toEqual([0]);
    const { receive: again } = only('(Object.getPrototypeOf(port).polluted = 1, Object.prototype.polluted = 1, { present() {}, receive() {}, save: () => new Uint8Array(1) })'); again(1, 1);
    expect(({} as { polluted?: number }).polluted).toBeUndefined();
  });

  it('should give the same room from its last state', () => {
    const { open, receive } = loaded(); open(1, 'line');
    const { saved } = receive(1, 1, 3, 0, 0); expect([...saved!]).toEqual([0, 0, 0, 0, 3]);
    expect(open(2, 'line', saved).saved).toEqual(saved);
  });

  it('should check what comes out before it copies it: sizes, bytes, seats, methods (W09)', () => {
    const still = 'present() {}, receive() {}, save: () => new Uint8Array(1)';
    expect(only(`{ ${still}, save: () => new Uint8Array(8192) }`).answer.error).toBeUndefined();
    expect(only(`{ ${still}, save: () => new Uint8Array(8193) }`).answer.error).toBe('RangeError');
    expect(only(`{ ${still}, save: () => { const small = new Uint8Array(1e8); Object.defineProperty(small, 'byteLength', { value: 1 }); return small; } }`).answer.error).toBe('RangeError');
    expect(only(`{ ${still}, save: () => [1] }`).answer.error).toBe('TypeError');
    expect(only(`{ ${still}, async save() { return new Uint8Array(1); } }`).answer.error).toBe('TypeError');
    expect(only(`{ ${still}, step() {} }`).answer.error).toBe('TypeError');
    expect(only('undefined').answer.error).toBe('TypeError');
    for (const [act, error] of [['port.send(1, new Uint8Array(8192))'], ['port.send(1, new Uint8Array(0))', 'RangeError'], ['port.send(1, "text")', 'RangeError'],
      ['port.send(0, new Uint8Array(1))', 'RangeError'], ['port.send(3, new Uint8Array(1))', 'RangeError'], ['port.close("all")', 'RangeError']] as const) {
      expect(only(`{ ${still}, receive() { ${act}; } }`).receive(1, 1).error, act).toBe(error);
    }
  });

  it('should let nothing of a message out through an error', () => {
    const { open, receive } = loaded();
    for (const game of ['throws', 'hostile', 'named']) { open(1, game); expect(receive(1, 7, 7)).toEqual({ error: 'Error' }); }
  });

  it('should forget a room that is dropped, and one that is at fault', () => {
    const { rules, open, receive } = loaded(); open(1, 'line'); open(2, 'throws'); expect(rules.rooms()).toBe(2);
    receive(2, 1); rules.run({ op: 'drop', room: 1 }); expect(rules.rooms()).toBe(0);
    expect(receive(1, 1, 3, 0, 0)).toEqual({});
  });

  it('should tell a script that does not load', () => {
    const rules = createRules();
    expect(rules.run({ op: 'load', source: 'var rooms = (' })).toEqual({ error: 'SyntaxError' });
    expect(rules.run({ op: 'open', room: 1, game: 'line', seats: 2, seed, options })).toEqual({ error: 'TypeError' });
  });
});

describe('rooms: the process of the rules', () => {
  it('should refuse files, network, programs, threads and native code, and have an empty environment', async () => {
    expect(canConfine()).toBe(true);
    const server = createServer((socket) => socket.destroy()); server.listen(0, '127.0.0.1'); await once(server, 'listening');
    process.env.ROOMS_TEST_SECRET = 'not for the rules';
    try {
      const child = fork(fileURLToPath(new URL('./fixtures/rooms/walls.mjs', import.meta.url)), [String((server.address() as AddressInfo).port)], confinement);
      const found: Record<string, string> = {}; child.on('message', (message) => { const [name, result] = message as [string, string]; found[name] = result; });
      const [code] = await Promise.race([once(child, 'exit'), new Promise<['still running']>((done) => { setTimeout(done, 4_000, ['still running']); })]);
      child.kill('SIGKILL');
      const denied = 'ERR_ACCESS_DENIED';
      expect([code, found]).toEqual([0, {
        'read a file': denied, 'read the environment of its parent': denied, 'list a folder': denied, 'write a file': denied, 'start a program': denied, 'start a thread': denied,
        'load native code': 'ERR_DLOPEN_DISABLED', 'make code from text': 'EvalError', fetch: denied, 'look up a name': denied,
        'open a TCP connection': denied, listen: denied, 'send by UDP': denied, environment: '',
      }]);
    } finally { delete process.env.ROOMS_TEST_SECRET; server.close(); }
  });
});
