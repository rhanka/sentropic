// The compiled package and a temporary account around it: the real service, its
// real memory process, the real store and the real hook command, each in a
// process of its own. Nothing here reads the home or the state of the person who runs the tests.
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statfsSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { vi } from 'vitest';
import { enrolWorkspace } from '../../src/memory-host/enrol.js';
import type { MemoryHostStatus } from '../../src/memory-host/host-contract.js';
import { resolveHookAccess } from '../../src/memory-host/registry.js';
import { callLocalSocket } from '../../src/workstation/local/client.js';
import type { LocalServiceStatus } from '../../src/workstation/local/service.js';
import { accepting, makeWorktree } from './fixture.js';

const PACKAGE = fileURLToPath(new URL('../../', import.meta.url));
const uid = process.getuid!();
/** The service needs ext4, xfs, btrfs or f2fs, and a machine id. A container has neither: only these two reads are answered for it. */
const DISKS = [0xef53, 0x58465342, 0x9123683e, 0xf2f52010];
const hasMachineId = (): boolean => existsSync('/etc/machine-id') && /^[0-9a-f]{32}\s*$/.test(readFileSync('/etc/machine-id', 'utf8'));
const AS_MACHINE = `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const { readFileSync, statfsSync } = fs;
fs.statfsSync = (path) => ({ ...statfsSync(path), type: 0xef53 });
fs.readFileSync = (path, ...rest) => (path === '/etc/machine-id' ? '${'a1'.repeat(16)}' : readFileSync(path, ...rest));
syncBuiltinESMExports();`;

/** The compiled files, inside the package folder so that Node finds the dependencies. */
export const compilePackage = (): string => {
  const place = mkdtempSync(join(PACKAGE, '.installed-service-'));
  for (const entry of readdirSync(join(PACKAGE, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
    const source = join(entry.parentPath, entry.name);
    const target = join(place, 'dist', source.slice(join(PACKAGE, 'src').length).replace(/\.ts$/, '.js'));
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, ts.transpileModule(readFileSync(source, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  }
  symlinkSync('../assets', join(place, 'assets'));
  writeFileSync(join(place, 'package.json'), '{"type":"module"}');
  return place;
};

/** The same files, with a memory process that waits for `open` before it opens the journal. */
export const holdOpening = (place: string): { readonly place: string; open(): void } => {
  const held = mkdtempSync(join(PACKAGE, '.installed-service-'));
  const gate = join(held, 'open');
  cpSync(place, held, { recursive: true, verbatimSymlinks: true });
  const folder = join(held, 'dist/memory-host');
  cpSync(join(folder, 'module-main.js'), join(folder, 'module-real.js'));
  writeFileSync(join(folder, 'module-main.js'), `import { existsSync } from 'node:fs';
    import { runLocalModule } from '../workstation/local/module-process.js';
    import { startMemoryModule } from './module-real.js';
    void runLocalModule(({ holds }) => startMemoryModule({ holds, beforeOpen: async () => {
      while (!existsSync(${JSON.stringify(gate)})) await new Promise((next) => { setTimeout(next, 20); });
    } }));`);
  return { place: held, open: () => writeFileSync(gate, '') };
};

export const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

export interface Ran { readonly code: number | null; readonly out: string; readonly err: string; readonly ms: number }
export type Account = Awaited<ReturnType<typeof createAccount>>;

export const createAccount = async (place: string) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'mem-svc-')));
  const root = makeWorktree(join(home, 'src', 'demo'));
  const [stateHome, runtimeHome, bin] = [join(home, 'state'), join(home, 'run'), join(home, 'bin')];
  const stateDir = join(stateHome, 'sentropic/mesh/memory');
  mkdirSync(bin);
  // BusyBox, in the test image, has no --pdeathsig. The service is always stopped by the test there.
  if (spawnSync('setpriv', ['--pdeathsig', 'TERM', '--', 'true']).status !== 0) {
    writeFileSync(join(bin, 'setpriv'), '#!/bin/sh\nshift 3\nexec "$@"\n', { mode: 0o755 });
  }
  const machine = DISKS.includes(statfsSync(home).type) && hasMachineId() ? [] : ['--import', join(home, 'as-machine.mjs')];
  if (machine.length > 0) writeFileSync(join(home, 'as-machine.mjs'), AS_MACHINE);
  const env = { HOME: home, PATH: `${bin}:${process.env.PATH}`, TZ: 'UTC', XDG_STATE_HOME: stateHome, XDG_RUNTIME_DIR: runtimeHome };
  const children = new Set<ChildProcess>();
  const start = (args: readonly string[], more: Readonly<Record<string, string>> = {}, input = '') => {
    const begun = performance.now();
    const child = spawn(process.execPath, [...machine, join(place, 'dist/workstation/local/cli.js'), ...args], { cwd: root, env: { ...env, ...more } });
    children.add(child);
    const seen = { out: '', err: '' };
    child.stdout.on('data', (chunk: Buffer) => { seen.out += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { seen.err += chunk.toString(); });
    const ended = new Promise<Ran>((done) => { child.once('close', (code) => { children.delete(child); done({ code, ...seen, ms: performance.now() - begun }); }); });
    child.stdin.on('error', () => {}).end(input);
    return { child, seen, ended };
  };
  const socket = (name: string): string => join(runtimeHome, 'sentropic/mesh', name);
  const control = () => callLocalSocket(socket('control.sock'), uid, { operation: 'status' }, { timeoutMs: 3_000 }) as Promise<LocalServiceStatus>;
  const memory = async () => (await control()).modules.memory;
  const status = () => callLocalSocket(socket('memory.sock'), uid, { operation: 'status' }, { timeoutMs: 5_000 }) as Promise<MemoryHostStatus>;
  const outcome = await enrolWorkspace({ workspace: root, clients: [{ cli: 'claude' }, { cli: 'codex' }], shareText: true }, { stateDir, openTty: accepting });
  if (!outcome.ok) throw new Error(outcome.reason);
  const { workspaceId } = outcome;

  return {
    home, root, stateDir, workspaceId, socket, start, status, memory,
    database: join(stateDir, 'workspaces', workspaceId, 'session.db'),
    run: (...args: string[]) => start(args).ended,
    serve: () => start(['serve']),
    serving: async (after?: number): Promise<number> => {
      const pid = await vi.waitFor(async () => {
        const module = await memory();
        if (module.state !== 'serving' || module.pid === after) throw new Error(`memory is ${module.state} (${module.reason})`);
        return module.pid!;
      }, { timeout: 20_000, interval: 50 });
      return pid;
    },
    position: async (): Promise<string | null> => (await status()).workspaces[0]!.position,
    /** The SQLite process of the memory process. */
    sqliteOf: (parent: number): number => {
      const found = readdirSync('/proc').filter((name) => /^\d+$/.test(name)).find((pid) => {
        try {
          return readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').at(-1)!.split(' ')[1] === String(parent)
            && readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('session.db');
        } catch { return false; }
      });
      if (found === undefined) throw new Error('no SQLite process');
      return Number(found);
    },
    /** One event of a CLI through the installed command, as the CLI runs it. */
    hook: (cli: 'claude' | 'codex', event: Readonly<Record<string, unknown>>) => start(['memory', 'hook', '--cli', cli],
      cli === 'claude' ? { CLAUDE_PROJECT_DIR: root } : {}, JSON.stringify({ session_id: `${cli}-session`, cwd: root, ...event })).ended,
    /** The same message as the hook sends for a typed text, with the reply of the service. */
    send: (text: string) => {
      const access = resolveHookAccess(stateDir, 'claude', root);
      if (!access.ok) throw new Error(access.reason);
      return callLocalSocket(socket('memory.sock'), uid, { operation: 'hook', token: access.token, message: { schemaVersion: 'sentropic.memory-hook/v1',
        cli: 'claude', moment: 'owner-text', sessionId: 'claude-session', startFolder: root, text, masked: 0 } }, { timeoutMs: 5_000 }) as Promise<{ state: string; reason?: string }>;
    },
    remove: async (): Promise<void> => {
      for (const child of children) child.kill('SIGTERM');
      await vi.waitFor(() => { if (children.size > 0) throw new Error('a program is still running'); }, { timeout: 16_000 }).catch(() => {
        for (const child of children) child.kill('SIGKILL');
      });
      if (existsSync(home)) rmSync(home, { recursive: true, force: true });
    },
  };
};
