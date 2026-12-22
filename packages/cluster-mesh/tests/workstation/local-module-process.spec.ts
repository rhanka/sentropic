import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_MODULE_READY, ModuleProcess, runLocalModule, stopOnPermanentExit, type ModuleSpec }
  from '../../src/workstation/local/module-process.js';

const READY = `process.send('${LOCAL_MODULE_READY}');`;
const STAY = 'setInterval(() => {}, 1000);';
const started: ModuleProcess[] = [];

function fake(script: string, overrides: Partial<ModuleSpec> = {}): ModuleProcess {
  const child = new ModuleProcess({
    name: 'memory', signalsReady: true, stopGraceMs: 2_000, onExit: stopOnPermanentExit,
    launch: () => ({ command: process.execPath, args: ['-e', script], env: process.env }),
    ...overrides,
  }, { restartDelaysMs: [0, 10] });
  started.push(child);
  return child;
}
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = (check: () => boolean) => vi.waitFor(() => { expect(check()).toBe(true); }, { timeout: 8_000, interval: 10 });

afterEach(async () => { await Promise.all(started.splice(0).map((child) => child.stop())); });

describe('module process', () => {
  it('is starting until the module says it is ready, then running, then off', async () => {
    const child = fake(`setTimeout(() => { ${READY} }, 100); ${STAY}`);
    expect(child.status()).toMatchObject({ state: 'off' });
    void child.start();
    await until(() => child.status().state === 'starting');
    expect((await child.settled(8_000)).state).toBe('running');
    const { pid } = child.status();
    await child.stop();
    expect(child.status()).toMatchObject({ state: 'off', pid: undefined, reason: undefined });
    expect(alive(pid!)).toBe(false);
  });

  it('restarts a killed module with a new pid', async () => {
    const child = fake(`${READY} ${STAY}`);
    const first = (await child.start().then(() => child.settled(8_000))).pid!;
    process.kill(first, 'SIGKILL');
    await until(() => child.status().state === 'running' && child.status().pid !== first);
    expect(child.status()).toMatchObject({ restarts: 1, reason: 'signal-SIGKILL' });
  });

  it('gives up after five restarts in 60 seconds, and an explicit restart starts again', async () => {
    let launches = 0;
    const child = fake('', { launch: () => {
      launches += 1;
      return { command: process.execPath, args: ['-e', 'process.exit(1)'], env: process.env };
    } });
    await child.start();
    expect(await child.settled(8_000)).toMatchObject({ state: 'failed', reason: 'restart-limit', restarts: 5 });
    expect(launches).toBe(6);
    await child.restart();
    await child.settled(8_000);
    expect(launches).toBe(12);
  });

  it('does not restart a permanent failure, nor a program that cannot be launched', async () => {
    const child = fake('process.exit(2)');
    await child.start();
    expect(await child.settled(8_000)).toMatchObject({ state: 'stopped', reason: 'exit-2', restarts: 0 });
    const missing = fake('', { launch: () => ({ command: '/nonexistent/program', args: [], env: {} }) });
    await missing.start();
    expect(await missing.settled(8_000)).toMatchObject({ state: 'stopped', reason: 'module-not-launched' });
  });

  it('kills a module that ignores the stop signal, after its grace time only', async () => {
    const child = fake(`process.on('SIGTERM', () => {}); ${READY} ${STAY}`, { stopGraceMs: 150 });
    const { pid } = await child.start().then(() => child.settled(8_000));
    const before = Date.now();
    await child.stop();
    expect(Date.now() - before).toBeGreaterThanOrEqual(140);
    expect(alive(pid!)).toBe(false);
  });

  it('stops while a restart is pending', async () => {
    const child = new ModuleProcess({
      name: 'memory', signalsReady: false, stopGraceMs: 500, onExit: () => ({ action: 'restart' }),
      launch: () => ({ command: process.execPath, args: ['-e', 'process.exit(1)'], env: process.env }),
    }, { restartDelaysMs: [200] });
    await child.start();
    await until(() => child.status().state === 'restarting');
    await child.stop();
    await delay(300);
    expect(child.status().state).toBe('off');
  });
});

describe('module side', () => {
  const host = () => Object.assign(new EventEmitter(), { send: vi.fn(), exit: vi.fn() });

  it('announces ready after start, and closes once when stopped or when the service disappears', async () => {
    for (const event of ['SIGTERM', 'disconnect']) {
      const fakeHost = host();
      const close = vi.fn(async () => {});
      await runLocalModule(async () => {
        expect(fakeHost.send).not.toHaveBeenCalled();
        return { close };
      }, fakeHost);
      expect(fakeHost.send).toHaveBeenCalledWith(LOCAL_MODULE_READY);
      fakeHost.emit(event);
      fakeHost.emit('SIGTERM');
      await vi.waitFor(() => { expect(fakeHost.exit).toHaveBeenCalledWith(0); });
      expect(close).toHaveBeenCalledTimes(1);
    }
  });

  it('exits 1 when start fails, and 0 when it is stopped during start', async () => {
    const failing = host();
    await runLocalModule(async () => { throw new Error('private detail'); }, failing);
    expect(failing.exit).toHaveBeenCalledWith(1);
    expect(failing.send).not.toHaveBeenCalled();
    const stopped = host();
    const close = vi.fn(async () => {});
    await runLocalModule(async () => { stopped.emit('SIGTERM'); return { close }; }, stopped);
    await vi.waitFor(() => { expect(stopped.exit).toHaveBeenCalledWith(0); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(stopped.send).not.toHaveBeenCalled();
  });
});
