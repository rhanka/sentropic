import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { endingWithService, LOCAL_MODULE_HELD, LOCAL_MODULE_READY, ModuleProcess, runLocalModule, type ExitDecision, type ModuleSpec }
  from '../../src/workstation/local/module-process.js';
import { LocalRefusal } from '../../src/workstation/local/server.js';

class FakeChild extends EventEmitter {
  readonly signals: string[] = [];
  constructor(readonly pid: number | undefined) { super(); }
  kill(signal: string): void { this.signals.push(signal); }
  end(code: number | null, signal: string | null = null): void { this.emit('exit', code, signal); }
}

describe('module process', () => {
  let children: FakeChild[];
  beforeEach(() => { children = []; vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] }); });
  afterEach(() => { vi.useRealTimers(); });
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
  const last = () => children.at(-1)!;
  const create = (overrides: Partial<ModuleSpec> = {}) => new ModuleProcess({
    name: 'memory', serving: 'signal', stopGraceMs: 10_000, launch: () => ({ command: 'x', args: [], env: {} }), ...overrides,
  }, () => {
    const child = new FakeChild(100 + children.length);
    children.push(child);
    return child;
  });

  it('serves only once the module says so, and stops with SIGTERM', async () => {
    const module = create();
    module.start();
    module.start();
    expect(children).toHaveLength(1);
    expect(module.status()).toEqual({ state: 'starting', degraded: false, pid: 100, failures: 0, reason: undefined });
    const settled = module.settled(25_000);
    last().emit('message', 'anything else');
    expect(module.status().state).toBe('starting');
    last().emit('message', LOCAL_MODULE_READY);
    expect((await settled).state).toBe('serving');
    const stopped = module.stop();
    expect(last().signals).toEqual(['SIGTERM']);
    last().end(0);
    await stopped;
    expect(module.status()).toEqual({ state: 'off', degraded: false, pid: undefined, failures: 0, reason: undefined });
    await pass(120_000);
    expect(children).toHaveLength(1);
  });

  it('kills a serving module that ignores SIGTERM, after its grace time only', async () => {
    const module = create();
    module.start();
    last().emit('message', LOCAL_MODULE_READY);
    const stopped = module.stop();
    await pass(9_999);
    expect(last().signals).toEqual(['SIGTERM']);
    await pass(1);
    expect(last().signals).toEqual(['SIGTERM', 'SIGKILL']);
    last().end(null, 'SIGKILL');
    await stopped;
  });

  it('waits 46 s for a module that opens and holds calls, or that is too busy to tell', async () => {
    for (const [said, calls] of [[['2', '3'], 3], [['unknown'], undefined], [[], undefined]] as const) {
      const module = create();
      module.start();
      const stopped = module.stop();
      for (const count of said) last().emit('message', `${LOCAL_MODULE_HELD}${count}`);
      await pass(45_999);
      expect(last().signals).toEqual(['SIGTERM']);
      await pass(1);
      expect(last().signals).toEqual(['SIGTERM', 'SIGKILL']);
      last().end(null, 'SIGKILL');
      expect(await stopped).toEqual({ lost: true, calls });
    }
  });

  it('keeps the 10 s of a module that serves, or that opens without any call', async () => {
    for (const [first, count, lost] of [[LOCAL_MODULE_READY, 2, true], [undefined, 0, false]] as const) {
      const module = create();
      module.start();
      if (first) last().emit('message', first);
      const stopped = module.stop();
      last().emit('message', `${LOCAL_MODULE_HELD}${count}`);
      await pass(10_000);
      expect(last().signals).toEqual(['SIGTERM', 'SIGKILL']);
      last().end(null, 'SIGKILL');
      expect(await stopped).toEqual({ lost, calls: count });
    }
  });

  it('reports a possible loss when the module dies while it is awaited, and none after a clean end', async () => {
    const ends = [[1, null, true], [0, null, false], [null, 'SIGTERM', false], [null, 'SIGABRT', true]] as const;
    for (const [code, signal, lost] of ends) {
      const module = create();
      module.start();
      const stopped = module.stop();
      last().end(code, signal);
      expect(await stopped).toEqual({ lost, calls: undefined });
    }
    const uncounted = create({ serving: 0 });
    uncounted.start();
    const stopped = uncounted.stop();
    last().end(1);
    expect(await stopped).toBeUndefined();
    expect(await uncounted.stop()).toBeUndefined();
    // Without a process, nothing can be lost.
    expect(await create().stop()).toEqual({ lost: false, calls: 0 });
  });

  it('never gives up: waits from 1 s to 60 s, and is degraded from the fifth failure on', async () => {
    const module = create();
    module.start();
    const waits = [1, 2, 4, 8, 16, 32, 60, 60, 60];
    for (const [index, seconds] of waits.entries()) {
      last().end(1);
      await pass(0);
      expect(module.status()).toMatchObject({ failures: index + 1, reason: 'exit-1', state: 'restarting', degraded: index >= 4 });
      await pass(seconds * 1_000 - 1);
      expect(children).toHaveLength(index + 1);
      await pass(1);
      expect(children).toHaveLength(index + 2);
    }
    expect(module.status()).toMatchObject({ state: 'starting', degraded: true });
    last().emit('message', LOCAL_MODULE_READY);
    expect(module.status()).toMatchObject({ state: 'serving', degraded: true });
    await pass(60_000);
    expect(module.status()).toMatchObject({ state: 'serving', degraded: false, failures: 0 });
    last().end(null, 'SIGKILL');
    await pass(1_000);
    expect(module.status()).toMatchObject({ state: 'starting', failures: 1, reason: 'signal-SIGKILL' });
    expect(children).toHaveLength(waits.length + 2);
  });

  it('tries again when the program is missing, and an explicit restart clears the count', async () => {
    let installed = false;
    const module = create({ launch: () => {
      if (!installed) throw new LocalRefusal('messaging-not-installed');
      return { command: 'x', args: [], env: {} };
    } });
    module.start();
    expect(await module.settled(25_000)).toMatchObject({ state: 'restarting', reason: 'messaging-not-installed', failures: 1 });
    await pass(1_000);
    expect(module.status().failures).toBe(2);
    installed = true;
    await module.stop();
    module.start();
    expect(module.status()).toMatchObject({ state: 'starting', failures: 0 });
    expect(children).toHaveLength(1);
  });

  it('follows the decision made after each exit', async () => {
    let decision: ExitDecision | Error = 'standby';
    const afterExit = vi.fn(async () => { if (decision instanceof Error) throw decision; return decision; });
    const module = create({ serving: 10_000, afterExit });
    module.start();
    const settled = module.settled(25_000);
    last().end(0);
    expect(await settled).toMatchObject({ state: 'standby', failures: 0, reason: 'exit-0' });
    await pass(14_999);
    expect(children).toHaveLength(1);
    await pass(1);
    expect(children).toHaveLength(2);
    // Still standby while the new try is not proven, then serving.
    expect(module.status()).toMatchObject({ state: 'standby', pid: 101 });
    await pass(10_000);
    expect(module.status().state).toBe('serving');
    decision = new Error('no answer');
    last().end(0);
    await pass(0);
    expect(module.status()).toMatchObject({ state: 'restarting', failures: 1 });
    decision = 'paused';
    await pass(1_000);
    last().end(0);
    await pass(3_600_000);
    expect(module.status()).toMatchObject({ state: 'paused', failures: 0 });
    expect(children).toHaveLength(3);
    module.start();
    expect(children).toHaveLength(4);
  });

  it('starts nothing more when it is stopped while waiting or while asking', async () => {
    let asked: AbortSignal | undefined;
    const module = create({ afterExit: (signal) => {
      asked = signal;
      return new Promise((resolve) => { signal.addEventListener('abort', () => resolve('restart')); });
    } });
    module.start();
    last().end(0);
    await module.stop();
    expect(asked!.aborted).toBe(true);
    await pass(120_000);
    expect([children.length, module.status().state]).toEqual([1, 'off']);
    const waiting = create();
    waiting.start();
    last().end(1);
    await pass(500);
    await waiting.stop();
    await pass(120_000);
    expect([children.length, waiting.status().state]).toEqual([2, 'off']);
  });
});

// The setpriv of BusyBox, in the Alpine test image, lacks this option. The Node 22 replay of CI has the real one.
const endsWithParent = spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true']).status === 0;

describe('end of the service', () => {
  it.skipIf(!endsWithParent && !process.env.CI)('ends a module when the service is killed, but not the session the module launched', async () => {
    const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
    const stay = 'setInterval(() => {}, 1000);';
    const module = `const s = require('node:child_process').spawn(process.execPath, ['-e', '${stay}'], { stdio: 'ignore' });
      console.log(process.pid + ' ' + s.pid); ${stay}`;
    const { command, args } = endingWithService({ command: process.execPath, args: ['-e', module], env: process.env });
    const service = spawn(process.execPath, ['-e', `require('node:child_process')
      .spawn(${JSON.stringify(command)}, ${JSON.stringify(args)}, { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }); ${stay}`],
    { stdio: ['ignore', 'pipe', 'inherit'] });
    const [child, session] = await new Promise<number[]>((resolve) => {
      service.stdout.once('data', (text: Buffer) => resolve(text.toString().trim().split(' ').map(Number)));
    });
    try {
      service.kill('SIGKILL');
      await vi.waitFor(() => { expect(alive(child!)).toBe(false); }, { timeout: 4_000 });
      expect(alive(session!)).toBe(true);
    } finally {
      process.kill(session!, 'SIGKILL');
    }
  });

  it('refuses to launch without setpriv, because a survivor would hold the journal', () => {
    expect(() => endingWithService({ command: 'x', args: [], env: { PATH: '/nonexistent' } }))
      .toThrow(expect.objectContaining({ code: 'setpriv-not-installed' }));
  });
});

describe('module side', () => {
  const host = () => Object.assign(new EventEmitter(), {
    send: vi.fn((_message: string, sent?: () => void) => { sent?.(); }), exit: vi.fn(),
  });

  it('has 9 s to close, less than the 10 s before its SIGKILL, even when it is still starting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const slow = host();
      await runLocalModule(async () => ({ close: () => new Promise((resolve) => { setTimeout(resolve, 7_000); }) }), slow);
      slow.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(slow.exit.mock.calls).toEqual([[0]]);
      for (const event of ['SIGTERM', 'disconnect']) {
        const wedged = host();
        void runLocalModule(({ holds }) => { holds(() => 0); return new Promise(() => {}); }, wedged);
        wedged.emit(event);
        await vi.advanceTimersByTimeAsync(8_999);
        expect(wedged.exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(wedged.exit.mock.calls).toEqual([[1]]);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('has 45 s when it still opens and holds calls, then says how many it leaves', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // The first holds calls at the signal, the second accepts one just after it.
      for (const early of [2, 0]) {
        const wedged = host();
        let calls = early;
        void runLocalModule(({ holds }) => { holds(() => calls); return new Promise(() => {}); }, wedged);
        wedged.emit('SIGTERM');
        expect(wedged.send.mock.calls.map(([message]) => message)).toEqual([`${LOCAL_MODULE_HELD}${early}`]);
        calls = 3;
        await vi.advanceTimersByTimeAsync(44_999);
        expect(wedged.exit).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(wedged.exit.mock.calls).toEqual([[1]]);
        expect(wedged.send).toHaveBeenLastCalledWith(`${LOCAL_MODULE_HELD}3`, expect.any(Function));
      }
      // It never says how many it holds: unknown is not zero. The channel is blocked too, so it leaves 0.5 s later.
      const silent = host();
      silent.send.mockImplementation(() => {});
      void runLocalModule(() => new Promise(() => {}), silent);
      silent.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(45_499);
      expect(silent.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(silent.exit.mock.calls).toEqual([[1]]);
      expect(silent.send).toHaveBeenLastCalledWith(`${LOCAL_MODULE_HELD}unknown`, expect.any(Function));
      const slow = host();
      const close = vi.fn(async () => {});
      void runLocalModule(async ({ holds }) => {
        holds(() => 1);
        await new Promise((resolve) => { setTimeout(resolve, 36_000); });
        return { close };
      }, slow);
      slow.emit('SIGTERM');
      await vi.advanceTimersByTimeAsync(60_000);
      expect(slow.exit.mock.calls).toEqual([[0]]);
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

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

  it('exits 1 with a stable code only when start fails, and 0 when it is stopped during start', async () => {
    const printed = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const failing = host();
    await runLocalModule(async () => { throw Object.assign(new Error('private detail'), { code: 'memory-store-busy' }); }, failing);
    await runLocalModule(async () => { throw new Error('private detail'); }, failing);
    expect(printed.mock.calls.flat()).toEqual(['module start failed: memory-store-busy\n', 'module start failed: internal-error\n']);
    printed.mockRestore();
    expect(failing.exit).toHaveBeenCalledWith(1);
    expect(failing.send).not.toHaveBeenCalled();
    const stopped = host();
    const close = vi.fn(async () => {});
    await runLocalModule(async () => { stopped.emit('SIGTERM'); return { close }; }, stopped);
    await vi.waitFor(() => { expect(stopped.exit).toHaveBeenCalledWith(0); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(stopped.send).not.toHaveBeenCalledWith(LOCAL_MODULE_READY);
  });
});
