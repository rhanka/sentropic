import { chmodSync, existsSync, lstatSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callLocalSocket } from '../../src/workstation/local/client.js';
import { LOCAL_FRAME_MAX_BYTES, type LocalCallV1 } from '../../src/workstation/local/frame.js';
import { listenLocal, LocalRefusal, type LocalServer } from '../../src/workstation/local/server.js';

const uid = process.getuid!();
// The service lock flushes to disk several times: in memory, a busy disk cannot slow the tests down.
const SCRATCH = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
let root: string;
beforeEach(() => { root = mkdtempSync(join(SCRATCH, 'mesh-svc-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

describe('local server', () => {
  const servers: LocalServer[] = [];
  let path: string;
  beforeEach(() => { path = join(root, 'sentropic', 'mesh', 'memory.sock'); });
  afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
  const listen = async (handle: (call: LocalCallV1) => unknown = () => 'done', limits = {}) => {
    const server = await listenLocal({ socketPath: path, uid, handle, ...limits });
    servers.push(server);
    return server;
  };
  const call = (operation = 'status', timeoutMs = 3_000) => callLocalSocket(path, uid, { operation }, { timeoutMs });
  const raw = (bytes: Buffer | string) => new Promise<string>((resolve) => {
    let text = '';
    const socket = createConnection({ path });
    socket.on('data', (chunk) => { text += chunk.toString(); });
    socket.on('error', () => {});
    socket.on('close', () => resolve(text));
    socket.write(bytes);
  });

  it('listens on a 0600 socket in a 0700 folder and removes it on close', async () => {
    const server = await listen();
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(lstatSync(join(root, 'sentropic', 'mesh')).mode & 0o777).toBe(0o700);
    expect(await call()).toBe('done');
    await server.close();
    expect(existsSync(path)).toBe(false);
  });

  it('answers a refusal by its code and hides any other error', async () => {
    await listen(({ operation }) => {
      throw operation === 'hook' ? new LocalRefusal('memory-off') : new Error('secret-token-value');
    });
    await expect(call('hook')).rejects.toMatchObject({ code: 'memory-off', refused: true });
    await expect(call('status')).rejects.toMatchObject({ code: 'internal-error', refused: true });
  });

  it('refuses an oversized or malformed frame without calling the handler or echoing it', async () => {
    let handled = 0;
    await listen(() => { handled += 1; }, { readTimeoutMs: 300 });
    expect(await raw(Buffer.alloc(LOCAL_FRAME_MAX_BYTES + 2, 0x61))).toContain('"code":"local-frame-too-large"');
    const answer = await raw('{"token":"secret-token-value"}\n');
    expect(answer).toContain('"code":"local-frame-invalid"');
    expect(answer).not.toContain('secret-token-value');
    expect(await raw('{"schemaVersion"')).toContain('"code":"local-read-timeout"');
    expect(handled).toBe(0);
  });

  it('limits the time of a call and the size of a result', async () => {
    await listen(({ operation }) => (operation === 'slow' ? delay(5_000, undefined, { ref: false })
      : 'x'.repeat(LOCAL_FRAME_MAX_BYTES)), { callTimeoutMs: 100 });
    await expect(call('slow')).rejects.toMatchObject({ code: 'local-call-expired', refused: true });
    await expect(call('big')).rejects.toMatchObject({ code: 'local-frame-too-large', refused: true });
  });

  it('refuses a live socket, replaces a dead one, and never removes anything else', async () => {
    await listen();
    await expect(listen()).rejects.toMatchObject({ code: 'local-socket-in-use' });
    expect(await call()).toBe('done');
    await servers.splice(0)[0]!.close();
    const dying = createServer();
    await new Promise<void>((done) => { dying.listen(join(root, 'dying.sock'), done); });
    renameSync(join(root, 'dying.sock'), path);
    await new Promise<void>((done) => { dying.close(() => done()); });
    await listen();
    expect(await call()).toBe('done');
    await servers.splice(0)[0]!.close();
    writeFileSync(path, 'keep');
    await expect(listen()).rejects.toMatchObject({ code: 'local-path-unsafe' });
    expect(existsSync(path)).toBe(true);
    rmSync(path);
    symlinkSync(join(root, 'elsewhere.sock'), path);
    await expect(listen()).rejects.toMatchObject({ code: 'local-path-unsafe' });
    rmSync(path);
    chmodSync(join(root, 'sentropic', 'mesh'), 0o755);
    await expect(listen()).rejects.toMatchObject({ code: 'local-path-unsafe' });
  });
});
