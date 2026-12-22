import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runLocalCli } from '../../src/workstation/local/cli.js';
import { controlHandler } from '../../src/workstation/local/control.js';
import { listenLocal, type LocalServer } from '../../src/workstation/local/server.js';
import type { LocalService, LocalServiceStatus } from '../../src/workstation/local/service.js';

const uid = process.getuid!();
// The service lock flushes to disk several times: in memory, a busy disk cannot slow the tests down.
const SCRATCH = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const status = (memory: string): LocalServiceStatus => ({
  schemaVersion: 'sentropic.local-status/v1', pid: 42, startedAt: '2026-12-22T00:00:00.000Z',
  modules: {
    memory: { enabled: true, state: memory, pid: 43, failures: 0, reason: undefined },
    messaging: { enabled: false, state: 'off', pid: undefined, failures: 0, reason: undefined },
  },
} as LocalServiceStatus);
const fakeService = (memory = 'serving') => ({
  status: vi.fn(() => status(memory)), enable: vi.fn(async () => status(memory)),
  disable: vi.fn(async () => status(memory)), restart: vi.fn(async () => status(memory)),
}) satisfies LocalService;
const call = (operation: string, message?: unknown) =>
  ({ schemaVersion: 'sentropic.local-call/v1', operation, message }) as const;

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
  });
  const listen = async (service: LocalService) => {
    server = await listenLocal({ socketPath: join(root, 'run/sentropic/mesh/control.sock'), uid, handle: controlHandler(service) });
  };

  it('hands the memory commands over unchanged', async () => {
    expect(await run('memory', 'hook', '--cli', 'claude')).toBe(7);
    expect(lines).toEqual(['memory:hook --cli claude']);
  });

  it('refuses unknown commands and modules with the usage', async () => {
    for (const argv of [[], ['other'], ['restart'], ['restart', 'other'], ['enable', 'memory', 'x'], ['serve', '--port']]) {
      expect(await run(...argv)).toBe(2);
    }
    expect(lines.every((line) => line.startsWith('Usage: cluster-mesh'))).toBe(true);
  });

  it('shows the status and reports whether a module really runs', async () => {
    const service = fakeService('degraded');
    await listen(service);
    expect(await run('status')).toBe(0);
    expect(lines).toEqual(['service: running, pid 42, since 2026-12-22T00:00:00.000Z',
      'memory: enabled, degraded, pid 43', 'messaging: disabled, off']);
    expect(await run('restart', 'memory')).toBe(1);
    expect(service.restart).toHaveBeenCalledWith('memory');
    expect(await run('disable', 'memory')).toBe(0);
    lines = [];
    expect(await run('doctor')).toBe(1);
    expect(lines).toContain('error memory: degraded');
    expect(lines).toContain('error memory socket: local-socket-missing');
    expect(lines).toContain('off   messaging');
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
  });

  it('serves until it is stopped, refuses a second one with exit 3, and says that memory is not installed', async () => {
    const serving = run('serve');
    await vi.waitFor(() => { expect(lines).toEqual(['sentropic-mesh: ready']); }, { timeout: 8_000 });
    expect(await run('serve')).toBe(3);
    expect(lines.at(-1)).toBe('sentropic-mesh: service-already-running');
    expect(await run('restart', 'memory')).toBe(1);
    expect(lines.at(-2)).toBe('memory: enabled, restarting, failures 1, reason memory-not-installed');
    controller.abort();
    expect(await serving).toBe(0);
  });
});
