import { chmodSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callLocalSocket } from '../../src/workstation/local/client.js';
import { decodeLocalCall, decodeLocalReply, encodeLocalCall, encodeLocalRefusal, encodeLocalResult,
  LOCAL_FRAME_MAX_BYTES, LocalFrameReader } from '../../src/workstation/local/frame.js';

const uid = process.getuid!();
const TOKEN = 'secret-token-value';
const code = (value: string) => expect.objectContaining({ code: value });
const line = (text: string) => Buffer.from(text);

describe('local frame', () => {
  it('round-trips a call and both replies, whatever the chunk size', () => {
    const encoded = encodeLocalCall({ operation: 'hook', token: TOKEN, message: { text: 'é\n"x"' } });
    const reader = new LocalFrameReader();
    let complete: Buffer | undefined;
    for (const byte of encoded) complete = reader.push(Buffer.from([byte]));
    expect(decodeLocalCall(complete!)).toEqual({
      schemaVersion: 'sentropic.local-call/v1', operation: 'hook', token: TOKEN, message: { text: 'é\n"x"' },
    });
    expect(decodeLocalReply(encodeLocalResult(undefined))).toMatchObject({ ok: true, result: null });
    expect(decodeLocalReply(encodeLocalRefusal('memory-off'))).toMatchObject({ ok: false, code: 'memory-off' });
  });

  it('enforces the size before the line is complete, and accepts the exact limit', () => {
    const reader = new LocalFrameReader();
    expect(reader.push(Buffer.alloc(LOCAL_FRAME_MAX_BYTES, 0x20))).toBeUndefined();
    expect(() => reader.push(line(' '))).toThrow(code('local-frame-too-large'));
    expect(() => encodeLocalCall({ operation: 'hook', message: 'x'.repeat(LOCAL_FRAME_MAX_BYTES) }))
      .toThrow(code('local-frame-too-large'));
  });

  it('refuses a second call, bad UTF-8, bad JSON and any other shape, without quoting it', () => {
    expect(() => new LocalFrameReader().push(line('{}\n{}\n'))).toThrow(code('local-frame-invalid'));
    const head = '{"schemaVersion":"sentropic.local-call/v1"';
    for (const bad of [Buffer.from([0x22, 0xff, 0x22]), line(`{"token":"${TOKEN}"`), line('[]'), line('null'),
      line(`${head}}`), line(`${head},"operation":"UP"}`), line(`${head},"operation":"a","token":1}`),
      line(`${head},"operation":"a","extra":"${TOKEN}"}`), line('{"schemaVersion":"v2","operation":"a"}')]) {
      expect(() => decodeLocalCall(bad)).toThrow(code('local-frame-invalid'));
      try { decodeLocalCall(bad); } catch (error) { expect(String((error as Error).stack)).not.toContain(TOKEN); }
    }
    expect(() => decodeLocalReply(line('{"schemaVersion":"sentropic.local-reply/v1","ok":false,"code":"a b"}')))
      .toThrow(code('local-frame-invalid'));
  });
});

describe('local client', () => {
  let dir: string;
  let path: string;
  let server: Server | undefined;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'mesh-client-')); path = join(dir, 's.sock'); });
  afterEach(async () => {
    await new Promise<void>((done) => { if (server) server.close(() => done()); else done(); });
    server = undefined;
    rmSync(dir, { recursive: true, force: true });
  });
  const serve = async (onConnection: (socket: Socket) => void): Promise<void> => {
    server = createServer(onConnection);
    await new Promise<void>((done) => { server!.listen(path, done); });
    chmodSync(path, 0o600);
  };
  const call = (timeoutMs = 1_000, asUid = uid) =>
    callLocalSocket(path, asUid, { operation: 'status', token: TOKEN }, { timeoutMs });

  it('returns the result and turns a refusal into its code', async () => {
    let answer = encodeLocalResult({ up: true });
    await serve((socket) => { socket.once('data', () => socket.end(answer)); });
    expect(await call()).toEqual({ up: true });
    answer = encodeLocalRefusal('memory-off');
    await expect(call()).rejects.toMatchObject({ code: 'memory-off', refused: true, message: 'memory-off' });
  });

  it('separates a missing socket, a dead one, a silent one, a cut one and a bad reply', async () => {
    await expect(call()).rejects.toMatchObject({ code: 'local-socket-missing', refused: false });
    let act: (socket: Socket) => void = () => {};
    await serve((socket) => { socket.on('error', () => {}); socket.resume(); act(socket); });
    await expect(call(50)).rejects.toMatchObject({ code: 'local-call-timeout' });
    act = (socket) => socket.destroy();
    await expect(call()).rejects.toMatchObject({ code: 'local-call-failed' });
    act = (socket) => { socket.end('nope\n'); };
    await expect(call()).rejects.toMatchObject({ code: 'local-reply-invalid' });
  });

  it('sends nothing to a socket that is open to others, foreign or behind a link', async () => {
    let connections = 0;
    await serve((socket) => { connections += 1; socket.destroy(); });
    await expect(call(1_000, uid + 1)).rejects.toMatchObject({ code: 'local-socket-unsafe' });
    chmodSync(path, 0o666);
    await expect(call()).rejects.toMatchObject({ code: 'local-socket-unsafe' });
    chmodSync(path, 0o600);
    symlinkSync(path, join(dir, 'link.sock'));
    await expect(callLocalSocket(join(dir, 'link.sock'), uid, { operation: 'status' }, { timeoutMs: 1_000 }))
      .rejects.toMatchObject({ code: 'local-socket-unsafe' });
    chmodSync(dir, 0o755);
    await expect(call()).rejects.toMatchObject({ code: 'local-socket-unsafe' });
    expect(connections).toBe(0);
  });
});
