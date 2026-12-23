import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { connectWith, type ConnectPorts, type State } from '@sentropic/contracts/rooms';
import { beforeEach, describe, expect, it } from 'vitest';
import { rules } from './fixtures/rooms/script.js';
import { World } from './fixtures/rooms/world.js';

/** A connection of a browser that does only what the test says. */
class Fake {
  onopen: (() => void) | null = null; onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null; onerror: (() => void) | null = null;
  binaryType = ''; sent: (string | Uint8Array)[] = []; closed = false;
  constructor(readonly address: string) {}
  send(data: string | Uint8Array): void { this.sent.push(data); }
  close(): void { this.closed = true; }
  hello = () => JSON.parse(String(this.sent[0])) as { device: string; take?: boolean; life?: string; ticket: string; rules: string };
  text(data: string): void { this.onmessage?.({ data }); }
  bytes(...data: number[]): void { this.onmessage?.({ data: Uint8Array.from(data).buffer }); }
  answer(connection = 1): void { this.onopen?.(); this.text(JSON.stringify({ seat: 1, life: 'A'.repeat(12) + this.hello().device, connection })); }
  end(code: number, reason = ''): void { this.onclose?.({ code, reason }); }
}
let world: World; let sockets: Fake[]; let ports: ConnectPorts; let said: string[]; let got: number[][];
beforeEach(() => {
  world = new World(4); sockets = []; said = []; got = [];
  ports = { socket: (address) => {
    const one = new Fake(address); sockets.push(one); return one as unknown as WebSocket;
  }, now: world.now, after: world.after, random: () => 0.5, bytes: world.bytes, page: () => 'https://games.example' };
});
const open = (options: object = {}, answered = true) => {
  const channel = connectWith(ports)('the.ticket', { rules, ...options });
  channel.onState((state: State, end) => { said.push(`${state}${end ? ` ${end.code}` : ''}`); }); channel.receive((bytes) => { got.push([...bytes]); });
  if (answered) sockets[0]!.answer();
  return channel;
};
const live = (): number => sockets.filter(({ closed }) => !closed).length;

describe('rooms contract: the frozen text', () => {
  it('should begin with the text that the apps have accepted, byte for byte', () => {
    const manifest = findPackageJSON('@sentropic/contracts', import.meta.url); if (!manifest) throw new Error('contracts is not installed');
    const text = readFileSync(join(dirname(manifest), 'src/rooms.ts')).subarray(0, 6_671);
    expect(createHash('sha256').update(text).digest('hex')).toBe('50457831588b0eabe196572da316e649ec630f846ba27847d631d302cd62708c');
  });
});

describe('rooms contract: connect', () => {
  it('should open the address of the page without the ticket, and say who enters', () => {
    const channel = open({ take: true }); expect(sockets[0]!.address).toBe('wss://games.example/rooms/ws');
    expect(sockets[0]!.hello()).toEqual({ ticket: 'the.ticket', rules, device: expect.stringMatching(/^[\w-]{16}$/), take: true });
    expect([channel.state, channel.place]).toEqual(['open', { seat: 1, life: expect.any(String), connection: 1 }]);
    expect(sockets[0]!.binaryType).toBe('arraybuffer');
    connectWith(ports)('t', { rules, base: 'http://127.0.0.1:8080' }); expect(sockets[1]!.address).toBe('ws://127.0.0.1:8080/rooms/ws');
  });

  it('should give each message in order, whole, and answer what was sent', () => {
    const channel = open(); sockets[0]!.bytes(1, 2); sockets[0]!.bytes(3); expect(got).toEqual([[1, 2], [3]]);
    channel.send(Uint8Array.of(7)); expect(sockets[0]!.sent.at(-1)).toEqual(Uint8Array.of(7));
  });

  it('should drop what is sent while it is not open', () => {
    const channel = open({}, false); channel.send(Uint8Array.of(1)); expect(sockets[0]!.sent).toEqual([]);
    sockets[0]!.answer(); sockets[0]!.end(1006); const count = sockets[0]!.sent.length; channel.send(Uint8Array.of(1));
    expect(sockets[0]!.sent).toHaveLength(count);
    expect(() => { channel.send(new Uint8Array(8_193)); }).toThrow(RangeError);
  });

  it('should ask for the seat again with the same device and `life`, but `take` only until it has been open', () => {
    open({ take: true }); const [one] = sockets; one!.end(1006); world.advance(100); sockets[1]!.onopen?.();
    expect(sockets[1]!.hello()).toMatchObject({ device: one!.hello().device, life: 'A'.repeat(12) + one!.hello().device });
    expect(sockets[1]!.hello().take).toBeUndefined();
  });

  it('should keep the device of a kept `life`, and forget one that is not', () => {
    open({ life: `${'B'.repeat(12)}${'C'.repeat(16)}` }); expect(sockets[0]!.hello()).toMatchObject({ device: 'C'.repeat(16) });
    open({ life: 'null' }, false); sockets[1]!.onopen?.(); expect(sockets[1]!.hello().life).toBeUndefined();
  });

  it('should let `take` lapse 30 s after the start when it has never been open', () => {
    open({ take: true }, false); let last: Fake | undefined;
    const from = world.now(); const taken: number[] = [];
    while (world.now() - from < 40_000) {
      const one = sockets.at(-1)!;
      if (one !== last) { last = one; one.onopen?.(); if (one.hello().take) taken.push(world.now() - from); one.end(1006); }
      world.advance(50);
    }
    expect(Math.max(...taken)).toBeGreaterThan(27_000); expect(Math.max(...taken)).toBeLessThanOrEqual(30_000);
  });

  it.each([4000, 4001, 4002, 4003, 4004, 4005, 4006, 4007])('should stop for good at %i', (code) => {
    const channel = open(); sockets[0]!.end(code, 'why'); world.advance(3_600_000); channel.retry(); channel.send(Uint8Array.of(1));
    expect([said, channel.state, sockets.length]).toEqual([['open', `closed ${code}`], 'closed', 1]); expect(world.pending()).toBe(0);
  });

  it.each([1001, 1006, 1009, 4010, 4011, 4012])('should come back after %i', (code) => {
    open(); sockets[0]!.end(code); world.advance(2_000); expect(sockets).toHaveLength(2); sockets[1]!.answer(2);
    expect(said.filter((state) => !state.startsWith('lost'))).toEqual(['open', 'open']);
  });

  it('should wait longer after each failure, 2 s at most, and never hold two connections', () => {
    open(); const gaps: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      const from = world.now(); const count = sockets.length; sockets.at(-1)!.end(1006);
      world.advance(5_000, () => sockets.length > count); gaps.push(world.now() - from);
      expect(live()).toBeLessThanOrEqual(sockets.length);
    }
    expect(gaps[0]).toBeLessThan(100); expect(Math.max(...gaps)).toBeLessThanOrEqual(2_000); expect(gaps.at(-1)).toBeGreaterThan(gaps[0]!);
  });

  it('should give up an attempt after 5 s without an answer, and ignore it afterwards', () => {
    open({}, false); world.advance(8_000); expect(sockets.length).toBeGreaterThan(1); expect(sockets[0]!.closed).toBe(true);
    expect(live()).toBeLessThanOrEqual(1);
    sockets[0]!.onopen?.(); sockets[0]!.onmessage?.({ data: '{"seat":2}' }); expect(sockets[0]!.sent).toEqual([]); expect(said).toEqual(['lost 1006']);
  });

  it('should ask a silent connection, keep one that answers, and leave one that does not', () => {
    const channel = open(); const [one] = sockets;
    for (let i = 0; i < 30; i += 1) { world.advance(1_000); if (one!.sent.at(-1) === '?') { one!.sent.push('answered'); one!.text('!'); } }
    expect([channel.state, sockets.length, one!.sent.filter((data) => data === 'answered').length]).toEqual(['open', 1, expect.any(Number)]);
    expect(one!.sent).toContain('answered');
    world.advance(8_000); expect([one!.closed, said[1]]).toEqual([true, 'lost 1006']);
  });

  it('should ask at once when the app says that the page is back, or try again at once', () => {
    const channel = open(); channel.retry(); expect(sockets[0]!.sent.at(-1)).toBe('?'); world.advance(3_000); expect(channel.state).toBe('lost');
    const before = sockets.length; sockets.at(-1)!.end(1006); channel.retry(); world.advance(0); expect(sockets.length).toBeGreaterThan(before);
  });

  it('should make a fresh attempt at once when the page is back during an attempt, and hold one connection', () => {
    const channel = open({ take: true }, false); world.advance(3_000); channel.retry(); channel.retry();
    expect([sockets.length, live(), sockets.at(-1)!.closed, said]).toEqual([3, 1, false, []]);
    const hello = sockets[0]!.onopen; expect(hello).toBeNull(); // nothing of the former attempt counts any more
    world.advance(4_900); expect(sockets).toHaveLength(3); // it has its own five seconds
    sockets[2]!.answer(); expect([sockets[2]!.hello().take, said]).toEqual([true, ['open']]);
    world.advance(4_000); expect(live()).toBe(1); expect(sockets).toHaveLength(3);
  });

  it('should do the same during an attempt that follows a cut', () => {
    const channel = open(); sockets[0]!.end(1006); world.advance(100); expect(sockets).toHaveLength(2);
    channel.retry(); expect([sockets.length, sockets[1]!.closed, live()]).toEqual([3, true, 1]); sockets[2]!.answer(2); expect(said).toEqual(['open', 'lost 1006', 'open']);
  });

  it('should not count a long stop of the page as a silence of the service', () => {
    open(); world.pause(60_000); world.advance(250); expect(said).toEqual(['open']);
  });

  it('should leave nothing running once closed by the app', () => {
    const channel = open(); channel.close(); channel.close(); sockets[0]!.end(1006); world.advance(60_000);
    expect([channel.state, sockets[0]!.closed, sockets.length, world.pending()]).toEqual(['closed', true, 1, 0]);
  });

  it('should go on when a listener of the app throws, and let the error out', () => {
    const channel = open(); channel.receive(() => { throw new Error('app'); }); expect(() => { sockets[0]!.bytes(1); }).not.toThrow();
    expect(() => { world.advance(1); }).toThrow('app'); sockets[0]!.bytes(2); expect(got).toEqual([[1], [2]]);
  });

  it('should ignore a text that it does not know', () => { const channel = open(); sockets[0]!.text('unknown'); sockets[0]!.text('{'); expect([channel.state, got]).toEqual(['open', []]); });
});
