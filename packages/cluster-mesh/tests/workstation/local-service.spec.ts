import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync,
  writeFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { callLocalSocket } from '../../src/workstation/local/client.js';
import { encodeLocalCall, LOCAL_FRAME_MAX_BYTES, type LocalCallV1 } from '../../src/workstation/local/frame.js';
import { LOCAL_MODULE_HELD, LOCAL_MODULE_READY, type ModuleLaunch, type ModuleSpec, type SpawnModule } from '../../src/workstation/local/module-process.js';
import { listenLocal, LocalRefusal, type LocalServer } from '../../src/workstation/local/server.js';
import { serveLocal, type LocalService, type LocalServiceStatus } from '../../src/workstation/local/service.js';
import { makeLockRec } from '../../src/workstation/shared/succession-lock.js';

// The containers of the tests have neither a disk where the lock of a dead service can be recovered, nor a machine id.
const disk = vi.hoisted(() => ({ type: 0xef53, slowSyncs: 0, machineId: 'a1'.repeat(16), memoryInstalled: false, keepNotice: false,
  unreadableUntil: 0, calls: [] as string[] }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs, default: fs,
    existsSync: (path: string) => fs.existsSync(path) || (disk.memoryInstalled && path.endsWith('/memory-host/module-main.js')),
    statfsSync: (path: string) => ({ ...fs.statfsSync(path), type: disk.type }),
    readFileSync: (path: string, ...rest: []) => (path === '/etc/machine-id' ? disk.machineId : fs.readFileSync(path, ...rest)),
    openSync: (path: string, ...rest: ['r']) => {
      if (path === `/proc/${process.pid}/stat` && Date.now() < disk.unreadableUntil) throw new Error('busy');
      return fs.openSync(path, ...rest);
    },
    fsyncSync: (descriptor: number) => {
      if (disk.slowSyncs-- > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_100);
      disk.calls.push(`sync ${fs.readlinkSync(`/proc/self/fd/${descriptor}`)}`);
      fs.fsyncSync(descriptor);
    },
    rmSync: (path: string, options: object) => {
      if (path.endsWith('last-stop.json')) {
        if (disk.keepNotice) throw new Error('disk error');
        disk.calls.push(`remove ${path}`);
      }
      fs.rmSync(path, options);
    },
  };
});
const { existsSync: realExists, statfsSync: realStatfs } = await vi.importActual<typeof import('node:fs')>('node:fs');

const uid = process.getuid!();
// The service lock flushes to disk several times: in memory, a busy disk cannot slow the tests down.
const SCRATCH = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
// The setpriv of BusyBox, in the Alpine test image, lacks this option. The Node 22 replay of CI has the real one.
const endsWithParent = spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true']).status === 0;
/** The same child without that protection, so that the other tests run everywhere. */
const unprotected: SpawnModule = ({ command, args, env }, withSignal) => spawn(command, args,
  { env, detached: true, stdio: ['ignore', 'inherit', 'inherit', ...(withSignal ? ['ipc' as const] : [])] });
let root: string;
beforeEach(() => { root = mkdtempSync(join(SCRATCH, 'mesh-svc-')); });
afterEach(() => {
  Object.assign(disk, { type: 0xef53, slowSyncs: 0, machineId: 'a1'.repeat(16), memoryInstalled: false, keepNotice: false,
    unreadableUntil: 0, calls: [] });
  rmSync(root, { recursive: true, force: true });
});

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
      : 'x'.repeat(LOCAL_FRAME_MAX_BYTES)), { callTimeoutMs: 100, drainTimeoutMs: 1 });
    await expect(call('slow')).rejects.toMatchObject({ code: 'local-call-expired', refused: true });
    await expect(call('big')).rejects.toMatchObject({ code: 'local-frame-too-large', refused: true });
  });

  it('processes once, and only once, the call of a caller that left while the service was blocked', async () => {
    const handled: unknown[] = [];
    await listen(({ message }) => { handled.push(message); });
    // spawnSync blocks this process, so the server too, during the whole life of the caller.
    const caller = spawnSync(process.execPath, ['-e', `const socket = require('node:net').connect(process.argv[1]);
      socket.write(process.argv[2], () => process.exit(0));`, path,
    encodeLocalCall({ operation: 'hook', message: 'left' }).toString()], { timeout: 4_000 });
    expect(caller.status).toBe(0);
    expect(handled).toEqual([]);
    await vi.waitFor(() => { expect(handled).toEqual(['left']); });
    await callLocalSocket(path, uid, { operation: 'hook', message: 'next' }, { timeoutMs: 3_000 });
    await delay(50);
    expect(handled).toEqual(['left', 'next']);
  });

  /** A handler that waits for `release`, and what it did. */
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started: unknown[] = [];
    const done: unknown[] = [];
    const handle = async ({ message }: LocalCallV1) => { started.push(message); await gate; done.push(message); };
    const hook = (message: string, timeoutMs = 3_000) => callLocalSocket(path, uid, { operation: 'hook', message }, { timeoutMs });
    const leave = () => expect(hook('left', 100)).rejects.toMatchObject({ code: 'local-call-timeout' });
    return { release, started, done, handle, hook, leave };
  };

  it('finishes once the call of a caller that gave up while its handler was blocked', async () => {
    const { release, started, done, handle, hook, leave } = gated();
    await listen(handle);
    await leave();
    await delay(50);
    expect([started, done]).toEqual([['left'], []]);
    release();
    await vi.waitFor(() => { expect(done).toEqual(['left']); });
    await hook('next');
    expect([started, done]).toEqual([['left', 'next'], ['left', 'next']]);
  });

  it('counts the calls whose caller left, and refuses more than its limit', async () => {
    const { release, started, done, handle, hook, leave } = gated();
    await listen(handle, { maxPendingCalls: 1 });
    await leave();
    await expect(hook('refused')).rejects.toMatchObject({ code: 'local-busy', refused: true });
    release();
    await vi.waitFor(() => { expect(done).toEqual(['left']); });
    await hook('next');
    expect(started).toEqual(['left', 'next']);
  });

  it('waits on close for a call whose caller left, but not for ever', async () => {
    const first = gated();
    const server = await listen(first.handle);
    await first.leave();
    let closed = false;
    const closing = server.close().then(() => { closed = true; });
    await delay(100);
    expect([closed, existsSync(path)]).toEqual([false, false]);
    first.release();
    await closing;
    expect(first.done).toEqual(['left']);
    const stuck = gated();
    const limited = await listen(stuck.handle, { drainTimeoutMs: 100 });
    await stuck.leave();
    await limited.close();
    expect(stuck.done).toEqual([]);
  });

  it('answers nobody once its folder or its socket is open to others', async () => {
    let handled = 0;
    await listen(() => { handled += 1; });
    const folder = join(root, 'sentropic', 'mesh');
    const frame = encodeLocalCall({ operation: 'status' });
    chmodSync(folder, 0o755);
    expect(await raw(frame)).toBe('');
    chmodSync(folder, 0o700);
    chmodSync(path, 0o666);
    expect(await raw(frame)).toBe('');
    chmodSync(path, 0o600);
    expect(handled).toBe(0);
    await call();
    expect(handled).toBe(1);
  });

  it('refuses a socket path that Linux cannot hold', async () => {
    await expect(listenLocal({ socketPath: join(root, 'x'.repeat(100), 'memory.sock'), uid, handle: () => 'done' }))
      .rejects.toMatchObject({ code: 'local-path-too-long' });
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
    name: 'memory', serving: 'signal', stopGraceMs: 5_000,
    launch: node(`process.send('${LOCAL_MODULE_READY}'); ${STAY}`),
  };
  const messaging = (script = STAY): ModuleSpec => ({
    name: 'messaging', serving: 0, stopGraceMs: 5_000, launch: node(script),
  });
  const serve = async (modules: readonly ModuleSpec[] = [memory, messaging()]) => {
    const controller = new AbortController();
    let ended!: Promise<void>;
    const service = await new Promise<LocalService>((resolve, reject) => {
      ended = serveLocal({ env, uid, stop: controller.signal, modules, onReady: resolve, ...(endsWithParent ? {} : { spawnModule: unprotected }) });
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
    await vi.waitFor(async () => { expect((await control('status')).modules.memory.state).toBe('serving'); }, { timeout: 8_000 });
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
    await vi.waitFor(() => { expect(again.service.status().modules.messaging).toMatchObject({ enabled: true, state: 'serving' }); });
    expect((await control('disable', 'messaging')).modules.messaging).toMatchObject({ enabled: false, state: 'off' });
  });

  it('refuses a second service and does not disturb the first', async () => {
    await serve();
    const pids = await bothRunning();
    await expect(serve()).rejects.toMatchObject({ code: 'service-already-running' });
    const { modules } = await control('status');
    expect([modules.memory.pid, modules.messaging.pid]).toEqual([pids.memory, pids.messaging]);
  });

  const stateDir = (): string => join(root, 'state/sentropic/mesh');
  it('takes over the lock of a dead service, even when the disk is slow or its process number is used again', async () => {
    // The second number is alive, but it is not the process that wrote the lock.
    for (const [pid, start, slowSyncs] of [[spawnSync('true').pid, undefined, 1], [process.pid, 'proc:1', 0]] as const) {
      mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
      const provenance = { ...makeLockRec('c'.repeat(32)), pid, ...(start ? { start } : {}) };
      writeFileSync(join(stateDir(), 'service.lock'), JSON.stringify(
        { pid, hostname: hostname(), startedAt: '2026-12-21T00:00:00.000Z', provenance }), { mode: 0o600 });
      disk.slowSyncs = slowSyncs;
      const { service, stop } = await serve([]);
      expect(service.status().pid).toBe(process.pid);
      await stop();
    }
  });

  it('waits for an answer about a holder that it cannot read at once', async () => {
    mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    writeFileSync(join(stateDir(), 'service.lock'), JSON.stringify({ pid: process.pid, hostname: hostname(),
      startedAt: '2026-12-21T00:00:00.000Z', provenance: makeLockRec('c'.repeat(32)) }), { mode: 0o600 });
    disk.unreadableUntil = Date.now() + 1_500;
    await expect(serve([])).rejects.toMatchObject({ code: 'service-already-running' });
    expect(Date.now()).toBeGreaterThanOrEqual(disk.unreadableUntil);
  });

  it('removes the notice of a loss for good at a stop that lost nothing, even without a memory process', async () => {
    const file = join(stateDir(), 'last-stop.json');
    const loss = { at: '2026-12-22T08:00:00.000Z', messages: 2 };
    const notice = async (enabled: string[]) => {
      mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
      writeFileSync(join(stateDir(), 'modules.json'), JSON.stringify({ schemaVersion: 'sentropic.local-modules/v1', enabled }));
      writeFileSync(file, JSON.stringify({ schemaVersion: 'sentropic.local-last-stop/v1', ...loss }));
      const running = await serve([{ ...memory, launch: () => { throw new LocalRefusal('memory-not-installed'); } }]);
      expect(running.service.status().modules.memory.possibleLoss).toEqual(loss);
      return running;
    };
    // Off, then waiting for its next try.
    for (const enabled of [[], ['memory']]) {
      const { stop } = await notice(enabled);
      disk.calls = [];
      await stop();
      expect(existsSync(file)).toBe(false);
      expect(disk.calls.slice(0, 2)).toEqual([`remove ${file}`, `sync ${stateDir()}`]);
    }
    const { service } = await notice(['memory']);
    disk.keepNotice = true;
    expect((await service.disable('memory')).modules.memory.possibleLoss).toEqual(loss);
    expect(existsSync(file)).toBe(true);
    disk.keepNotice = false;
  });

  it('refuses a disk or a machine where the lock of a killed service would stay for ever', async () => {
    disk.type = 0x01021994;
    await expect(serve([])).rejects.toMatchObject({ code: 'local-state-filesystem-unsupported' });
    disk.type = 0xef53;
    disk.machineId = '';
    await expect(serve([])).rejects.toMatchObject({ code: 'local-machine-id-missing' });
  });

  it('gives each module its own memory limit', async () => {
    disk.memoryInstalled = true;
    // Not in /dev/shm, which may forbid programs.
    const bin = mkdtempSync(join(tmpdir(), 'mesh-path-'));
    onTestFinished(() => { rmSync(bin, { recursive: true, force: true }); });
    for (const name of ['h2a', 'node']) writeFileSync(join(bin, name), '#!/bin/sh\n', { mode: 0o755 });
    const launches: ModuleLaunch[] = [];
    const controller = new AbortController();
    let ended!: Promise<void>;
    const service = await new Promise<LocalService>((resolve) => {
      ended = serveLocal({ env: { ...env, PATH: bin }, uid, stop: controller.signal, onReady: resolve, spawnModule: (launch) => {
        launches.push(launch);
        const child = new EventEmitter();
        return Object.assign(child, { pid: 999_999, kill: () => setImmediate(() => child.emit('exit', 0, null)) });
      } });
    });
    void service.enable('messaging');
    await vi.waitFor(() => { expect(launches).toHaveLength(2); });
    controller.abort();
    await ended;
    const [memoryLaunch, messagingLaunch] = launches;
    expect(memoryLaunch!.args).toEqual(['--max-old-space-size=4096', expect.stringMatching(/\/memory-host\/module-main\.js$/)]);
    expect(messagingLaunch!.args).toEqual(['--max-old-space-size=1024', join(bin, 'h2a'), 'mcp-central-serve', '--supervised']);
    expect(launches.map(({ env: given }) => given.NODE_OPTIONS)).toEqual([undefined, undefined]);
  });

  it('starts nothing more once its stop has begun, even in the middle of a restart', async () => {
    const child = Object.assign(new EventEmitter(), { pid: 999_999, kill: vi.fn() });
    const spawnModule = vi.fn(() => child);
    const controller = new AbortController();
    let ended!: Promise<void>;
    const service = await new Promise<LocalService>((resolve) => {
      ended = serveLocal({ env, uid, stop: controller.signal, modules: [memory], spawnModule, onReady: resolve });
    });
    const restart = expect(service.restart('memory')).rejects.toMatchObject({ code: 'service-stopping' });
    const queued = expect(service.restart('memory')).rejects.toMatchObject({ code: 'service-stopping' });
    await vi.waitFor(() => { expect(child.kill).toHaveBeenCalledWith('SIGTERM'); });
    controller.abort();
    await delay(20);
    child.emit('exit', 0, null);
    await Promise.all([restart, queued, ended]);
    expect(spawnModule).toHaveBeenCalledTimes(1);
  });

  it.each([['memory', 'messaging'], ['messaging', 'memory']] as const)(
    'restarts %s alone when its process is killed: %s keeps the same pid', async (killed, other) => {
      await serve();
      const pids = await bothRunning();
      process.kill(pids[killed], 'SIGKILL');
      await vi.waitFor(async () => {
        const module = (await control('status')).modules[killed];
        expect(module.state).toBe('serving');
        expect(module.pid).not.toBe(pids[killed]);
      }, { timeout: 8_000 });
      const { modules, pid } = await control('status');
      expect(modules[other]).toMatchObject({ pid: pids[other], failures: 0 });
      expect(pid).toBe(process.pid);
    });

  it('restarts one module on request and keeps the other', async () => {
    await serve();
    const pids = await bothRunning();
    const { modules } = await control('restart', 'memory');
    expect(modules.memory).toMatchObject({ state: 'serving', failures: 0 });
    expect(modules.memory.pid).not.toBe(pids.memory);
    expect(modules.messaging.pid).toBe(pids.messaging);
  });

  it('gives up on a memory that does not finish opening, without delaying messaging, and says so at the next start', async () => {
    const wedged: ModuleSpec = {
      name: 'memory', serving: 'signal', stopGraceMs: 200, openingGraceMs: 1_200,
      launch: node(`process.on('SIGTERM', () => process.send('${LOCAL_MODULE_HELD}2')); process.send('up'); ${STAY}`),
    };
    let up!: () => void;
    const opened = new Promise<void>((resolve) => { up = resolve; });
    const controller = new AbortController();
    let ended!: Promise<void>;
    const service = await new Promise<LocalService>((resolve) => {
      ended = serveLocal({ env, uid, stop: controller.signal, modules: [wedged, messaging()], onReady: resolve,
        spawnModule: (launch, withSignal) => {
          const child = unprotected(launch, withSignal);
          child.on('message', (message) => { if (message === 'up') up(); });
          return child;
        } });
    });
    await opened;
    const { modules } = await service.enable('messaging');
    const begun = Date.now();
    controller.abort();
    await vi.waitFor(() => { expect(alive(modules.messaging.pid!)).toBe(false); }, { interval: 10 });
    expect(alive(modules.memory.pid!)).toBe(true);
    await ended;
    expect(Date.now() - begun).toBeGreaterThanOrEqual(1_190);
    expect(alive(modules.memory.pid!)).toBe(false);
    const next = await serve([memory]);
    expect(next.service.status().modules.memory.possibleLoss).toEqual({ at: expect.stringMatching(/^2\d{3}-.*Z$/), messages: 2 });
    expect(next.service.status().modules.memory.enabled).toBe(true);
    await next.stop();
    // The last stop was clean.
    expect((await serve([memory])).service.status().modules.memory).not.toHaveProperty('possibleLoss');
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

describe('installed command', () => {
  const STAY = 'setInterval(() => {}, 1000);';
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  // The lock of a dead service is recovered on some disks only, and with a machine id. A container has neither, so the
  // service gets both there. The recovery itself is the real one, with the real proof that the holder is dead.
  const recoverable = [0xef53, 0x58465342, 0x9123683e].includes(realStatfs(tmpdir()).type) && realExists('/etc/machine-id');
  let home: string;
  let state: string;
  let processes: ChildProcess[];
  let session: number | undefined;
  // The Node 22 replay of CI has to prove these two tests: there, a missing setpriv is a failure and not a skip.
  const provable = endsWithParent || Boolean(process.env.CI);
  // Programs must be executable here, and /dev/shm may forbid it.
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'mesh-bin-'));
    state = recoverable ? join(home, 'state') : mkdtempSync(join(SCRATCH, 'mesh-state-'));
    processes = [];
    session = undefined;
  });
  afterEach(() => {
    for (const child of processes) child.kill('SIGKILL');
    if (session && alive(session)) process.kill(session, 'SIGKILL');
    for (const folder of [home, state]) rmSync(folder, { recursive: true, force: true });
  });

  /** The shape of an installed package: compiled files, a linked command, a memory module, an h2a. */
  const install = (): void => {
    for (const folder of ['local', 'shared', 'consent', 'local/h2a/runtime/identity']) {
      const source = new URL(`../../src/workstation/${folder}/`, import.meta.url);
      mkdirSync(join(home, 'dist/workstation', folder), { recursive: true });
      for (const name of readdirSync(source).filter((file) => file.endsWith('.ts'))) {
        const { outputText } = ts.transpileModule(readFileSync(new URL(name, source), 'utf8'),
          { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } });
        writeFileSync(join(home, 'dist/workstation', folder, name.replace(/\.ts$/, '.js')), outputText);
      }
    }
    writeFileSync(join(home, 'package.json'), '{"type":"module"}');
    mkdirSync(join(home, 'dist/memory-host'));
    writeFileSync(join(home, 'dist/memory-host/module-main.js'), `import { runLocalModule } from '../workstation/local/module-process.js';
      import { localServicePaths } from '../workstation/local/paths.js';
      import { listenLocal } from '../workstation/local/server.js';
      import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
      const uid = process.getuid();
      const open = async () => {
        writeFileSync('${home}/memory.pid', String(process.pid));
        while (existsSync('${home}/blocked')) await new Promise((resolve) => setTimeout(resolve, 20));
      };
      runLocalModule(async ({ holds }) => {
        let opened;
        let texts = 0;
        holds(() => texts);
        const opening = new Promise((resolve) => { opened = resolve; });
        const server = await listenLocal({ socketPath: localServicePaths(process.env, uid).memorySocket, uid,
          handle: async ({ operation, message }) => {
            if (operation === 'status') return { pid: process.pid, secret: process.env.H2A_SECRET ?? null };
            texts += 1;
            await opening;
            appendFileSync('${home}/journal', message + '\\n');
            texts -= 1;
            return 'recorded';
          } });
        await open();
        opened();
        return server;
      });`);
    writeFileSync(join(home, 'machine.mjs'), `import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const { readFileSync, statfsSync } = fs;
      fs.statfsSync = (path) => ({ ...statfsSync(path), type: 0xef53 });
      fs.readFileSync = (path, ...rest) => (path === '/etc/machine-id' ? '${'a1'.repeat(16)}' : readFileSync(path, ...rest));
      syncBuiltinESMExports();`);
    mkdirSync(join(home, 'bin'));
    writeFileSync(join(home, 'bin/package.json'), '{"type":"commonjs"}');
    symlinkSync('../dist/workstation/local/cli.js', join(home, 'bin/cluster-mesh'));
    writeFileSync(join(home, 'bin/h2a'), `#!/usr/bin/env node
      const { existsSync, writeFileSync } = require('node:fs');
      const blocked = existsSync('${home}/blocked');
      if (blocked && process.argv[2] === 'central') { writeFileSync('${home}/status.pid', String(process.pid)); ${STAY} }
      else if (blocked) process.exitCode = 0;
      else if (process.argv[2] === 'central') console.log('{"running":false,"paused":false}');
      else { const s = require('node:child_process').spawn(process.execPath, ['-e', '${STAY}'], { stdio: 'ignore' });
        writeFileSync('${home}/session.pid', String(s.pid)); ${STAY} }`, { mode: 0o755 });
    mkdirSync(join(state, 'sentropic/mesh'), { recursive: true, mode: 0o700 });
    writeFileSync(join(state, 'sentropic/mesh/modules.json'),
      '{"schemaVersion":"sentropic.local-modules/v1","enabled":["memory","messaging"]}');
  };
  const run = (...args: string[]) => {
    const child = spawn(process.execPath, [...(recoverable ? [] : ['--import', join(home, 'machine.mjs')]), join(home, 'bin/cluster-mesh'), ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { HOME: home, PATH: `${join(home, 'bin')}:${process.env.PATH}`, H2A_SECRET: 'x',
        XDG_RUNTIME_DIR: join(home, 'run'), XDG_STATE_HOME: state },
    });
    processes.push(child);
    const output = { text: '' };
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk: Buffer) => { output.text += chunk.toString(); });
    const exit = new Promise<number | null>((resolve) => { child.once('exit', resolve); });
    return { child, output, exit };
  };
  const call = (socket: string) => callLocalSocket(join(home, 'run/sentropic/mesh', socket), uid, { operation: 'status' }, { timeoutMs: 3_000 });
  const pidIn = (name: string) => vi.waitFor(() => {
    const pid = Number(readFileSync(join(home, name), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    return pid;
  }, { timeout: 8_000 });
  const ends = (...pids: number[]) => vi.waitFor(() => { expect(pids.map(alive)).toEqual(pids.map(() => false)); }, { timeout: 8_000 });
  const up = async () => {
    rmSync(join(home, 'session.pid'), { force: true });
    const begun = Date.now();
    const service = run('serve');
    const memory = await vi.waitFor(() => call('memory.sock'), { timeout: 8_000 })
      .catch((error: Error) => {
        throw new Error(`${error.message} after ${Date.now() - begun} ms; the service printed: ${service.output.text}`);
      }) as { pid: number; secret: unknown };
    const { modules } = await call('control.sock') as LocalServiceStatus;
    session = await pidIn('session.pid');
    return { ...service, memory, messaging: modules.messaging.pid! };
  };

  // Seven real programs run here one after the other: this budget is for the whole path.
  it.skipIf(!provable)('serves through its link; after a kill -9 both modules end, the session lives and the next start works', async () => {
    install();
    const first = await up();
    expect(first.output.text).toContain('sentropic-mesh: ready');
    expect(first.memory.secret).toBeNull();
    const second = run('serve');
    expect(await second.exit).toBe(3);
    expect(second.output.text).toContain('service-already-running');
    first.child.kill('SIGKILL');
    await ends(first.memory.pid, first.messaging);
    const survivor = session!;
    expect(alive(survivor)).toBe(true);
    process.kill(survivor, 'SIGKILL');
    const next = await up();
    expect(next.memory.pid).not.toBe(first.memory.pid);
    next.child.kill('SIGTERM');
    expect(await next.exit).toBe(0);
    expect([alive(next.memory.pid), alive(next.messaging), alive(session!)]).toEqual([false, false, true]);
  }, 30_000);

  it.skipIf(!provable)('leaves nothing behind when it is killed while memory opens and h2a does not answer', async () => {
    install();
    writeFileSync(join(home, 'blocked'), '');
    const service = run('serve');
    const [memory, status] = [await pidIn('memory.pid'), await pidIn('status.pid')];
    expect((await call('control.sock') as LocalServiceStatus).modules.memory).toMatchObject({ state: 'starting', pid: memory });
    service.child.kill('SIGKILL');
    await ends(status);
    rmSync(join(home, 'blocked'));
    await ends(memory);
    const next = await up();
    next.child.kill('SIGTERM');
    expect(await next.exit).toBe(0);
  }, 30_000);

  // The opening lasts longer than the 10 s of an ordinary stop: that is the point.
  it.skipIf(!provable)('writes once, before it ends, a text accepted while memory opens', async () => {
    install();
    writeFileSync(join(home, 'blocked'), '');
    const service = run('serve');
    const memory = await pidIn('memory.pid');
    const text = { operation: 'hook', message: 'a text of the owner' };
    await expect(callLocalSocket(join(home, 'run/sentropic/mesh/memory.sock'), uid, text, { timeoutMs: 300 }))
      .rejects.toMatchObject({ code: 'local-call-timeout' });
    service.child.kill('SIGTERM');
    await delay(11_000);
    expect([alive(service.child.pid!), alive(memory), existsSync(join(home, 'journal'))]).toEqual([true, true, false]);
    rmSync(join(home, 'blocked'));
    expect(await service.exit).toBe(0);
    expect(alive(memory)).toBe(false);
    const next = await up();
    expect(readFileSync(join(home, 'journal'), 'utf8')).toBe('a text of the owner\n');
    expect((await call('control.sock') as LocalServiceStatus).modules.memory).not.toHaveProperty('possibleLoss');
    next.child.kill('SIGTERM');
    expect(await next.exit).toBe(0);
  }, 40_000);
});
