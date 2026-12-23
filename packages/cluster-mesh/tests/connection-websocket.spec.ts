import type { IncomingMessage } from 'node:http';
import { createServer } from 'node:http';
import { connect as dial, type AddressInfo } from 'node:net';
import { Duplex } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { createWebSocketEndpoint, type WebSocketConnection, type WebSocketEndpoint, type WebSocketEndpointOptions, type WebSocketPeer } from '../src/connection/websocket.js';
import { until, WebSocket, WebSocketServer } from './fixtures/rooms/real.js';
import { World } from './fixtures/rooms/world.js';

type Done = (error?: Error) => void;
/** One peer of `ws`, whose network belongs to the test. */
class Peer {
  readonly OPEN = 1; readonly CLOSED = 3; readyState = 1; bufferedAmount = 0; pings = 0; ended: string[] = [];
  readonly writes: { data: string | Uint8Array; binary: boolean; done: Done }[] = []; throws: Error | undefined;
  private readonly listeners: Record<string, ((...args: never[]) => void)[]> = {};
  on(event: string, listener: (...args: never[]) => void): void { (this.listeners[event] ??= []).push(listener); }
  emit(event: string, ...args: unknown[]): void { for (const listener of this.listeners[event] ?? []) listener(...args as never[]); }
  send(data: string | Uint8Array, { binary }: { binary: boolean }, done: Done): void { if (this.throws) throw this.throws; this.writes.push({ data, binary, done }); }
  ping(): void { this.pings += 1; }
  close(code: number, reason?: string): void { this.readyState = 2; this.ended.push(`${code} ${reason ?? ''}`); }
  terminate(): void { this.ended.push('terminated'); this.gone(); }
  gone(): void { this.readyState = 3; this.emit('close'); }
}

let world: World; let peers: Peer[]; let connections: WebSocketConnection[]; let told: string[]; let settle: (() => void)[]; let handshake: boolean;
class Server {
  handleUpgrade(_request: IncomingMessage, _socket: Duplex, _head: Buffer, done: (peer: never) => void): void {
    if (!handshake) return; const peer = new Peer(); peers.push(peer); done(peer as unknown as WebSocketPeer as never);
  }
  close(): void { told.push('server closed'); }
}
const make = (extra: Partial<WebSocketEndpointOptions> = {}): WebSocketEndpoint => createWebSocketEndpoint({
  WebSocketServer: Server, maxPayloadBytes: 100, maxBufferedBytes: 100, full: { code: 4012, reason: 'slow' }, maxWaiting: 2, silenceMs: 30_000, after: world.after,
  admit: ({ headers }) => headers.origin === 'https://games.example',
  accept: (connection, settled) => {
    connections.push(connection); settle.push(settled);
    return { message: (data, binary) => { told.push(`${binary ? 'bytes' : 'text'} ${Buffer.from(data).toString()}`); }, closed: () => { told.push('closed'); } };
  },
  ...extra,
});
const headers = { connection: 'keep-alive, Upgrade', upgrade: 'WebSocket', 'sec-websocket-key': 'x', origin: 'https://games.example' };
/** One upgrade; what the socket is answered without a handshake. */
const arrive = (endpoint: WebSocketEndpoint, request: { method?: string; headers?: object } = {}): { said: () => string; socket: Duplex } => {
  let said = ''; const socket = new Duplex({ read() {}, write(chunk: Buffer, _encoding, done) { said += chunk.toString(); done(); } });
  endpoint.handle({ method: 'GET', ...request, headers: { ...headers, ...request.headers } } as unknown as IncomingMessage, socket, Buffer.alloc(0));
  return { said: () => said.split('\r\n')[0] ?? '', socket };
};
beforeEach(() => { world = new World(); peers = []; connections = []; told = []; settle = []; handshake = true; });

describe('websocket connection: admission', () => {
  it('should refuse what is not an upgrade, and what the host does not admit', () => {
    const endpoint = make();
    for (const request of [{ method: 'POST' }, { headers: { connection: 'close' } }, { headers: { upgrade: 'h2c' } },
      { headers: { 'sec-websocket-key': undefined } }, { headers: { origin: 'https://other.example' } }, { headers: { origin: undefined } }]) {
      expect(arrive(endpoint, request).said()).toBe('HTTP/1.1 400 Bad Request');
    }
    expect(peers).toHaveLength(0); expect(endpoint.measures().waiting).toBe(0);
  });

  it('should let few connections wait, and give each place back once (W14)', () => {
    const endpoint = make(); arrive(endpoint); arrive(endpoint);
    expect(arrive(endpoint).said()).toBe('HTTP/1.1 503 Service Unavailable');
    settle[0]!(); settle[0]!(); peers[0]!.gone(); expect(endpoint.measures()).toMatchObject({ waiting: 1, connections: 1 });
    expect(arrive(endpoint).said()).toBe(''); expect(endpoint.measures().waiting).toBe(2);
    peers[1]!.gone(); expect(endpoint.measures()).toMatchObject({ waiting: 1, connections: 1 });
  });

  it('should give the place back when the handshake never ends', async () => {
    const endpoint = make(); handshake = false; const { socket } = arrive(endpoint); expect(endpoint.measures().waiting).toBe(1);
    socket.destroy(); await until(() => endpoint.measures().waiting === 0);
  });

  it('should refuse only the socket whose handshake throws, and give its place back once', async () => {
    let broken = false;
    class Broken extends Server {
      override handleUpgrade(...all: Parameters<Server['handleUpgrade']>): void { if (broken) throw new Error('handshake'); super.handleUpgrade(...all); }
    }
    const endpoint = make({ WebSocketServer: Broken }); arrive(endpoint); broken = true;
    const { said, socket } = arrive(endpoint); expect(said()).toBe('HTTP/1.1 400 Bad Request'); expect(endpoint.measures().waiting).toBe(1);
    expect(() => socket.emit('error', new Error('reset'))).not.toThrow();
    socket.destroy(); await until(() => socket.closed); expect(endpoint.measures()).toMatchObject({ waiting: 1, connections: 1 });
    broken = false; expect(arrive(endpoint).said()).toBe(''); expect(connections).toHaveLength(2);
  });

  it('should cut the socket, and write no answer into it, when what follows the handshake throws', () => {
    const endpoint = make({ accept: () => { throw new Error('host'); } }); const { said, socket } = arrive(endpoint);
    expect([said(), socket.destroyed, endpoint.measures().waiting]).toEqual(['', true, 0]);
  });
});

describe('websocket connection: writing', () => {
  it('should write texts and bytes, and refuse beyond the limit by closing that peer only', () => {
    make(); const endpoint = make(); arrive(endpoint); arrive(endpoint); const [one, two] = connections;
    expect([one!.write('é'), one!.write(Uint8Array.of(1))]).toEqual([true, true]);
    expect(peers[0]!.writes.map(({ binary }) => binary)).toEqual([false, true]);
    peers[0]!.bufferedAmount = 98; expect(one!.write('é')).toBe(true); expect(endpoint.measures().bufferedBytes).toBe(98);
    expect(one!.write('éé')).toBe(false); // 4 bytes, 2 characters
    expect([one!.closed, two!.closed, peers[0]!.ended]).toEqual([true, false, ['4012 slow']]);
    expect(one!.write('a')).toBe(false); expect(peers[0]!.writes).toHaveLength(3);
  });

  it('should settle `flush` once all has left, then keep reporting the first write that failed, as Remote does (W23)', async () => {
    arrive(make()); const [one] = connections; const [peer] = peers; let flushed = false;
    one!.write('a'); one!.write('b'); const all = one!.flush().then(() => { flushed = true; });
    peer!.writes[0]!.done(); await Promise.resolve(); expect(flushed).toBe(false);
    peer!.writes[1]!.done(); await all; await expect(one!.flush()).resolves.toBeUndefined();
    one!.write('c'); one!.write('d'); peer!.writes[2]!.done(new Error('first')); peer!.writes[3]!.done(new Error('second'));
    for (let i = 0; i < 2; i += 1) await expect(one!.flush()).rejects.toThrow('first');
  });

  it('should report an exception of the write in the same way', async () => {
    arrive(make()); peers[0]!.throws = new Error('thrown'); expect(connections[0]!.write('a')).toBe(true);
    peers[0]!.throws = undefined; connections[0]!.write('b'); peers[0]!.writes[0]!.done();
    await expect(connections[0]!.flush()).rejects.toThrow('thrown');
  });
});

describe('websocket connection: the end', () => {
  it('should tell nothing after the closing, and the end once', () => {
    arrive(make()); const [peer] = peers; peer!.emit('message', Buffer.from('a'), true); connections[0]!.close(4000, 'done');
    connections[0]!.close(4001, 'failed');
    peer!.emit('message', Buffer.from('b'), true); peer!.gone(); world.advance(60_000);
    expect([told, peer!.ended]).toEqual([['bytes a', 'closed'], ['4000 done']]); expect(world.pending()).toBe(0);
  });

  it('should cut a peer that does not answer the closing for 2 s', () => {
    arrive(make()); connections[0]!.close(4000); world.advance(1_990); expect(told).toEqual([]); world.advance(20); expect(told).toEqual(['closed']);
    expect(peers[0]!.ended).toEqual(['4000 ', 'terminated']);
  });

  it('should ask a silent peer, keep the one that answers or speaks, and cut the other within 30 s', () => {
    const endpoint = make(); arrive(endpoint); arrive(endpoint); arrive(endpoint); settle[0]!();
    for (let i = 0; i < 4; i += 1) { world.advance(15_000); peers[0]!.emit('pong'); }
    expect([peers[0]!.ended, peers[0]!.pings, peers[1]!.ended]).toEqual([[], 4, ['terminated']]);
  });

  it('should close in a bounded time, refuse what comes meanwhile, and close once', async () => {
    const endpoint = make(); arrive(endpoint); arrive(endpoint); const all = endpoint.close(1001, 'moved'); peers[0]!.gone();
    expect(arrive(endpoint).said()).toBe('HTTP/1.1 503 Service Unavailable'); expect(told).toEqual(['closed']);
    world.advance(2_000); await all; await endpoint.close(1001); expect(told).toEqual(['closed', 'closed', 'server closed']);
  });
});

describe('websocket connection: with `ws`', () => {
  it('should carry messages, close a peer that sends too much, and leave nothing behind', async () => {
    const endpoint = make({ WebSocketServer, maxPayloadBytes: 8_192, maxBufferedBytes: 65_536, accept: (connection, settled) => {
      settled(); return { message: (data) => { connection.write(data); }, closed: () => { told.push('closed'); } };
    } });
    const server = createServer(); server.on('upgrade', (request, socket, head) => endpoint.handle(request, socket, head));
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    const { port } = server.address() as AddressInfo; const got: string[] = []; const ends: number[] = [];
    const client = async () => {
      const one = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: 'https://games.example' }); one.on('error', () => undefined);
      one.on('message', (data) => got.push(data.toString())); one.on('close', (code) => ends.push(code));
      await until(() => one.readyState === one.OPEN); return one;
    };
    const first = await client(); const second = await client();
    first.send(Buffer.from('hello')); await until(() => got.length); expect(got).toEqual(['hello']);
    first.send(new Uint8Array(8_193)); await until(() => ends.length); expect(ends).toEqual([1009]);
    await endpoint.close(1001, 'moved'); await until(() => ends.length === 2); expect(ends[1]).toBe(1001); expect(second.readyState).not.toBe(second.OPEN);
    expect(told.filter((line) => line === 'closed')).toHaveLength(2); expect(endpoint.measures()).toEqual({ connections: 0, waiting: 0, bufferedBytes: 0 });
    const refused = await new Promise<string>((done) => {
      const raw = dial(port, '127.0.0.1'); raw.on('data', (data) => { done(data.toString().split('\r\n')[0] ?? ''); raw.destroy(); });
      raw.write('GET / HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
    });
    expect(refused).toBe('HTTP/1.1 503 Service Unavailable'); server.close();
  });
});
