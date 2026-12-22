import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callLocalSocket } from '../../src/workstation/local/client.js';
import { LOCAL_FRAME_MAX_BYTES, type LocalCallV1 } from '../../src/workstation/local/frame.js';
import { messagingExit } from '../../src/workstation/local/messaging.js';
import { LOCAL_MODULE_READY, stopOnPermanentExit, type ModuleSpec } from '../../src/workstation/local/module-process.js';
import { listenLocal, LocalRefusal, type LocalServer } from '../../src/workstation/local/server.js';
import { serveLocal, type LocalService, type LocalServiceStatus } from '../../src/workstation/local/service.js';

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

describe('sentropic-mesh service', () => {
  const stops: (() => Promise<void>)[] = [];
  const sessions: number[] = [];
  let env: Record<string, string>;
  beforeEach(() => { env = { XDG_RUNTIME_DIR: join(root, 'run'), XDG_STATE_HOME: join(root, 'state'), HOME: root }; });
  afterEach(async () => {
    await Promise.all(stops.splice(0).map((stop) => stop()));
    for (const pid of sessions.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  });
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const node = (script: string) => () => ({ command: process.execPath, args: ['-e', script], env: process.env });
  const STAY = 'setInterval(() => {}, 1000);';
  const memory: ModuleSpec = {
    name: 'memory', signalsReady: true, stopGraceMs: 5_000, onExit: stopOnPermanentExit,
    launch: node(`process.send('${LOCAL_MODULE_READY}'); ${STAY}`),
  };
  const messaging = (script = STAY): ModuleSpec => ({
    name: 'messaging', signalsReady: false, stopGraceMs: 5_000, onExit: messagingExit, launch: node(script),
  });
  const serve = async (modules: readonly ModuleSpec[] = [memory, messaging()]) => {
    const controller = new AbortController();
    let ended!: Promise<void>;
    const service = await new Promise<LocalService>((resolve, reject) => {
      ended = serveLocal({ env, uid, stop: controller.signal, modules, onReady: resolve });
      ended.catch(reject);
    });
    const stop = async () => { controller.abort(); await ended; };
    stops.push(stop);
    return { service, stop };
  };
  const control = (operation: string, module?: string) => callLocalSocket(join(root, 'run/sentropic/mesh/control.sock'), uid,
    { operation, ...(module ? { message: { module } } : {}) }, { timeoutMs: 9_000 }) as Promise<LocalServiceStatus>;
  const bothRunning = async () => {
    await control('enable', 'messaging');
    await vi.waitFor(async () => { expect((await control('status')).modules.memory.state).toBe('running'); }, { timeout: 8_000 });
    const { modules } = await control('status');
    return { memory: modules.memory.pid!, messaging: modules.messaging.pid! };
  };

  it('starts memory, and leaves messaging off until it is enabled for good', async () => {
    const { service, stop } = await serve();
    expect(service.status().modules).toMatchObject({ memory: { enabled: true }, messaging: { enabled: false, state: 'off' } });
    await expect(control('restart', 'messaging')).rejects.toMatchObject({ code: 'module-disabled' });
    const pids = await bothRunning();
    await stop();
    expect([alive(pids.memory), alive(pids.messaging)]).toEqual([false, false]);
    const again = await serve();
    expect(again.service.status().modules.messaging).toMatchObject({ enabled: true, state: 'running' });
    expect((await control('disable', 'messaging')).modules.messaging).toMatchObject({ enabled: false, state: 'off' });
  });

  it('refuses a second service and does not disturb the first', async () => {
    await serve();
    const pids = await bothRunning();
    await expect(serve()).rejects.toMatchObject({ code: 'service-already-running' });
    const { modules } = await control('status');
    expect([modules.memory.pid, modules.messaging.pid]).toEqual([pids.memory, pids.messaging]);
  });

  it.each([['memory', 'messaging'], ['messaging', 'memory']] as const)(
    'restarts %s alone when its process is killed: %s keeps the same pid', async (killed, other) => {
      await serve();
      const pids = await bothRunning();
      process.kill(pids[killed], 'SIGKILL');
      await vi.waitFor(async () => {
        const module = (await control('status')).modules[killed];
        expect(module.state).toBe('running');
        expect(module.pid).not.toBe(pids[killed]);
      }, { timeout: 8_000 });
      const { modules, pid } = await control('status');
      expect(modules[other]).toMatchObject({ pid: pids[other], restarts: 0 });
      expect(pid).toBe(process.pid);
    });

  it('restarts one module on request and keeps the other', async () => {
    await serve();
    const pids = await bothRunning();
    const { modules } = await control('restart', 'memory');
    expect(modules.memory).toMatchObject({ state: 'running', restarts: 0 });
    expect(modules.memory.pid).not.toBe(pids.memory);
    expect(modules.messaging.pid).toBe(pids.messaging);
  });

  it('leaves the CLI sessions of messaging alive on restart, on a crash and on stop', async () => {
    const file = join(root, 'session.pid');
    // The hardest case: a plain child, in the process group of messaging.
    const { stop } = await serve([memory, messaging(`const { spawn } = require('node:child_process');
      const session = spawn(process.execPath, ['-e', '${STAY}'], { stdio: 'ignore' });
      require('node:fs').appendFileSync('${file}', session.pid + '\\n'); ${STAY}`)]);
    const launched = async (count: number) => {
      await vi.waitFor(() => {
        const pids = readFileSync(file, 'utf8').trim().split('\n').map(Number);
        expect(pids).toHaveLength(count);
        sessions.splice(0, sessions.length, ...pids);
      }, { timeout: 8_000 });
    };
    const pids = await bothRunning();
    await launched(1);
    process.kill(pids.messaging, 'SIGKILL');
    await launched(2);
    await control('restart', 'messaging');
    await launched(3);
    await stop();
    expect(sessions.map(alive)).toEqual([true, true, true]);
  });
});
