import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { runLocalCli } from '../../src/workstation/local/cli.js';
import { controlHandler } from '../../src/workstation/local/control.js';
import { listenLocal, LocalRefusal, type LocalServer } from '../../src/workstation/local/server.js';
import type { LocalService, LocalServiceStatus } from '../../src/workstation/local/service.js';
import { makeLockRec } from '../../src/workstation/shared/succession-lock.js';

// The containers of the tests have neither a disk where the lock of the service can be recovered, nor a machine id.
const machine = vi.hoisted(() => ({ id: 'a1'.repeat(16) }));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs, default: fs,
    statfsSync: (path: string) => ({ ...fs.statfsSync(path), type: 0xef53 }),
    readFileSync: (path: string, ...rest: []) => (path === '/etc/machine-id' ? machine.id : fs.readFileSync(path, ...rest)),
  };
});

const uid = process.getuid!();
// The service lock flushes to disk several times: in memory, a busy disk cannot slow the tests down.
const SCRATCH = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const status = (memory: string, degraded = false): LocalServiceStatus => ({
  schemaVersion: 'sentropic.local-status/v1', pid: 42, startedAt: '2026-12-22T00:00:00.000Z',
  modules: {
    memory: { enabled: true, state: memory, degraded, pid: 43, failures: degraded ? 5 : 0, reason: undefined },
    messaging: { enabled: false, state: 'off', degraded: false, pid: undefined, failures: 0, reason: undefined },
    remote: { enabled: false, state: 'off', degraded: false, pid: undefined, failures: 0, reason: undefined },
  },
} as LocalServiceStatus);
const fakeService = (memory = 'serving', degraded = false) => ({
  status: vi.fn(() => status(memory, degraded)), enable: vi.fn(async () => status(memory, degraded)),
  disable: vi.fn(async () => status(memory, degraded)), restart: vi.fn(async () => status(memory, degraded)),
}) satisfies LocalService;
const call = (operation: string, message?: unknown) =>
  ({ schemaVersion: 'sentropic.local-call/v1', operation, message }) as const;
const FOLLOW_PAGE = '0f9b6c1e-2d3a-4b5c-8d6e-7f8091a2b3c4';
const FOLLOW_INSTANCE = 'claude:pages-demo:0123456789ab';

describe('control operations', () => {
  it('routes the four operations and refuses anything else', async () => {
    const service = fakeService();
    const handle = controlHandler(service);
    expect(handle(call('status'))).toEqual(status('serving'));
    for (const operation of ['enable', 'disable', 'restart'] as const) {
      await handle(call(operation, { module: 'messaging' }));
      expect(service[operation]).toHaveBeenCalledExactlyOnceWith('messaging');
    }
    for (const message of [undefined, null, 'memory', {}, { module: 'other' }, { module: 'memory', force: true }]) {
      expect(() => handle(call('restart', message))).toThrow(expect.objectContaining({ code: 'module-unknown' }));
    }
    expect(() => handle(call('exec'))).toThrow(expect.objectContaining({ code: 'operation-unknown' }));
  });
});

describe('cluster-mesh command', () => {
  let root: string;
  let env: Record<string, string>;
  let server: LocalServer | undefined;
  let lines: string[];
  let controller: AbortController;
  beforeEach(() => {
    root = mkdtempSync(join(SCRATCH, 'mesh-cli-'));
    env = { XDG_RUNTIME_DIR: join(root, 'run'), XDG_STATE_HOME: join(root, 'state'), HOME: root };
    lines = [];
    controller = new AbortController();
  });
  afterEach(async () => { controller.abort(); await server?.close(); server = undefined; rmSync(root, { recursive: true, force: true }); });
  const run = (...argv: string[]) => runLocalCli(argv, {
    env, uid, stop: () => controller.signal, out: (line) => { lines.push(line); }, err: (line) => { lines.push(line); },
    memory: async (args) => { lines.push(`memory:${args.join(' ')}`); return 7; },
    pagesFollow: async (args) => { lines.push(`pages-follow:${args.join(' ')}`); return 7; },
  });
  const listen = async (service: LocalService) => {
    server = await listenLocal({ socketPath: join(root, 'run/sentropic/mesh/control.sock'), uid, handle: controlHandler(service) });
  };

  it('hands the memory commands over unchanged', async () => {
    expect(await run('memory', 'hook', '--cli', 'claude')).toBe(7);
    expect(lines).toEqual(['memory:hook --cli claude']);
  });

  it('hands the follow command over unchanged', async () => {
    expect(await run('pages', 'follow', '--site', 'https://pages.sent-tech.ca', '--page', FOLLOW_PAGE, '--as', FOLLOW_INSTANCE, '--once')).toBe(7);
    expect(lines).toEqual([`pages-follow:--site https://pages.sent-tech.ca --page ${FOLLOW_PAGE} --as ${FOLLOW_INSTANCE} --once`]);
  });

  it('refuses a wrong follow address, page or instance with the usage and code 2', async () => {
    const real = (...argv: string[]) => runLocalCli(argv, {
      env, uid, stop: () => controller.signal,
      out: (line) => { lines.push(line); }, err: (line) => { lines.push(line); }
    });
    const good = ['pages', 'follow', '--site', 'https://pages.sent-tech.ca', '--page', FOLLOW_PAGE, '--as', FOLLOW_INSTANCE];
    const badOrigin = [...good]; badOrigin[3] = 'http://pages.sent-tech.ca';
    const pathOrigin = [...good]; pathOrigin[3] = 'https://pages.sent-tech.ca/page';
    const shortInstance = [...good]; shortInstance[7] = 'claude:demo';
    for (const argv of [badOrigin, pathOrigin, shortInstance, [...good.slice(0, 5)], ['pages', 'other']]) {
      lines = [];
      expect(await real(...argv)).toBe(2);
      expect(lines[0]).toMatch(/^Usage: cluster-mesh/);
    }
  });

  it('refuses unknown commands and modules with the usage', async () => {
    for (const argv of [[], ['other'], ['restart'], ['restart', 'other'], ['enable', 'memory', 'x'], ['serve', '--port']]) {
      expect(await run(...argv)).toBe(2);
    }
    expect(lines.every((line) => line.startsWith('Usage: cluster-mesh'))).toBe(true);
  });

  it.each([['mesh', 'remote', 'the sentropic-remote service does'], ['remote', 'memory', 'sentropic-mesh service runs memory']])(
    'names the other service when %s does not know the module %s', async (_answering, module, sentence) => {
      // An answer of the other service, on the socket where the command asks.
      const socketPath = join(root, 'run/sentropic', module === 'remote' ? 'remote' : 'mesh', 'control.sock');
      server = await listenLocal({ socketPath, uid, handle: () => { throw new LocalRefusal('module-unknown'); } });
      expect(await run('restart', module)).toBe(1);
      expect(lines).toEqual([expect.stringMatching(/^Failed: module-unknown \(.+\)$/)]);
      expect(lines[0]).toContain(sentence);
    });

  it('shows the status and reports whether a module really runs', async () => {
    const service = fakeService('paused');
    await listen(service);
    expect(await run('status')).toBe(0);
    expect(lines).toEqual(['service: running, pid 42, since 2026-12-22T00:00:00.000Z',
      'memory: enabled, paused, pid 43', 'messaging: disabled, off', 'remote: disabled, off']);
    expect(await run('restart', 'memory')).toBe(1);
    expect(service.restart).toHaveBeenCalledWith('memory');
    expect(await run('disable', 'memory')).toBe(0);
    lines = [];
    expect(await run('doctor')).toBe(1);
    expect(lines).toContain('error memory: paused');
    expect(lines).toContain('error memory socket: local-socket-missing');
    expect(lines).toContain('off   messaging');
  });

  it('tells a module that is opening from one that is slow, standing by or down', async () => {
    const again = 'A module is not ready yet: run `cluster-mesh status` again in a moment.';
    await listen(fakeService('starting', true));
    expect(await run('restart', 'memory')).toBe(1);
    expect(lines.slice(1)).toEqual(['memory: enabled, starting, degraded, pid 43, failures 5', 'messaging: disabled, off',
      'remote: disabled, off', again]);
    lines = [];
    expect(await run('doctor')).toBe(1);
    expect(lines).toEqual(expect.arrayContaining(['wait  memory: starting', 'warn  memory: degraded, failures 5']));
    for (const state of ['serving', 'standby']) {
      await server!.close();
      await listen(fakeService(state, state === 'serving'));
      lines = [];
      expect(await run('restart', 'memory')).toBe(0);
      expect(lines).not.toContain(again);
    }
  });

  it('says that messages may have been lost at the last stop, with their number when it is known', async () => {
    const at = '2026-12-22T08:00:00.000Z';
    for (const [messages, text] of [[null, 'messages, number unknown,'], [1, '1 message'], [3, '3 messages']] as const) {
      const service = fakeService();
      const { modules, ...rest } = status('serving');
      service.status.mockReturnValue({ ...rest, modules: { ...modules, memory: { ...modules.memory, possibleLoss: { at, messages } } } });
      await listen(service);
      lines = [];
      await run('status');
      await run('doctor');
      expect(lines).toContain(`memory: ${text} may have been lost at the last stop, ${at}`);
      expect(lines).toContain(`warn  memory: ${text} may have been lost at the last stop, ${at}`);
      await server!.close();
    }
  });

  it('does not wait 80 s for a status', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      server = await listenLocal({ socketPath: join(root, 'run/sentropic/mesh/control.sock'), uid, drainTimeoutMs: 1,
        handle: () => new Promise(() => {}) });
      const asked = run('status');
      await vi.advanceTimersByTimeAsync(3_000);
      expect(await asked).toBe(1);
      expect(lines).toEqual(['Failed: local-call-timeout']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('changes the setting without a service, but cannot restart', async () => {
    expect(await run('status')).toBe(1);
    expect(await run('restart', 'memory')).toBe(1);
    expect(lines).toEqual(['Failed: local-socket-missing', 'Failed: local-socket-missing']);
    expect(await run('enable', 'messaging')).toBe(0);
    const file = join(root, 'state/sentropic/mesh/modules.json');
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toEqual(['memory', 'messaging']);
    expect(await run('disable', 'memory')).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8')).enabled).toEqual(['messaging']);
  });

  it('refuses to serve with a wrong setting or an open folder, with an exit code that is not retried', async () => {
    mkdirSync(join(root, 'state/sentropic/mesh'), { recursive: true, mode: 0o700 });
    writeFileSync(join(root, 'state/sentropic/mesh/modules.json'), '{"enabled":["memory"]}');
    expect(await run('serve')).toBe(2);
    expect(lines).toEqual(['sentropic-mesh: module-settings-invalid']);
    rmSync(join(root, 'state'), { recursive: true });
    mkdirSync(join(root, 'state/sentropic/mesh'), { recursive: true, mode: 0o755 });
    expect(await run('serve')).toBe(2);
    expect(lines.at(-1)).toBe('sentropic-mesh: local-path-unsafe');
    env.XDG_STATE_HOME = join(root, 'other');
    env.XDG_RUNTIME_DIR = join(root, 'x'.repeat(100));
    expect(await run('serve')).toBe(2);
    expect(lines.at(-1)).toBe('sentropic-mesh: local-path-too-long');
  });

  it('does not retry a lock whose holder cannot be judged, and says what to do', async () => {
    const stateDir = join(root, 'state/sentropic/mesh');
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    // Written under another machine id, for example before the system was installed again.
    writeFileSync(join(stateDir, 'service.lock'), JSON.stringify({ pid: process.pid, hostname: hostname(),
      startedAt: '2026-12-21T00:00:00.000Z', provenance: { ...makeLockRec('c'.repeat(32)), host: 'b2'.repeat(16) } }), { mode: 0o600 });
    expect(await run('serve')).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^sentropic-mesh: service-lock-not-recovered \(.*check that no other .* then delete service\.lock/);
  });

  it('refuses a machine whose identity file is empty or not valid, and names that file', async () => {
    const reason = 'local-machine-id-missing (/etc/machine-id is absent, empty or not valid)';
    onTestFinished(() => { machine.id = 'a1'.repeat(16); });
    for (const id of ['', '\n', 'uninitialized\n', '0'.repeat(32)]) {
      machine.id = id;
      lines = [];
      expect(await run('serve')).toBe(2);
      expect(await run('doctor')).toBe(1);
      expect(lines).toEqual(expect.arrayContaining([`sentropic-mesh: ${reason}`, `error state folder: ${reason}`]));
    }
  });

  it('serves until it is stopped, refuses a second one with exit 3, and says that memory is not installed', async () => {
    const serving = run('serve');
    await vi.waitFor(() => { expect(lines).toEqual(['sentropic-mesh: ready']); }, { timeout: 8_000 });
    expect(await run('serve')).toBe(3);
    expect(lines.at(-1)).toBe('sentropic-mesh: service-already-running');
    expect(await run('restart', 'memory')).toBe(1);
    expect(lines).toContain('memory: enabled, restarting, failures 1, reason memory-not-installed');
    controller.abort();
    expect(await serving).toBe(0);
  });
});
