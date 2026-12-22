import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { endingWithService, LOCAL_MODULE_READY, runLocalModule } from '../../src/workstation/local/module-process.js';

// The setpriv of BusyBox, in the Alpine test image, lacks this option. The Node 22 replay of CI has the real one.
const endsWithParent = spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true']).status === 0;

describe('end of the service', () => {
  it.skipIf(!endsWithParent)('ends a module when the service is killed, but not the session the module launched', async () => {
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
    expect(stopped.send).not.toHaveBeenCalled();
  });
});
