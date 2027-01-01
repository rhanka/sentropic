import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const assets = new URL('../../assets/', import.meta.url);
const sources = new URL('../../src/workstation/local/', import.meta.url);

// The Node 22 replay of CI copies src and tests without assets. A package without its unit file still fails.
describe.skipIf(!existsSync(assets))('sentropic-mesh.service', () => {
  const text = existsSync(assets) ? readFileSync(new URL('local/sentropic-mesh.service', assets), 'utf8') : '';
  const settings = text.split('\n').filter((line) => line.includes('=') && !line.startsWith('#'))
    .map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)] as const);
  const values = (name: string) => settings.filter(([key]) => key === name).map(([, value]) => value);

  it('runs the frozen command in the frozen slice', () => {
    expect(values('ExecStart')).toEqual(
      ['%h/.local/share/sentropic/mesh/node %h/.local/share/sentropic/mesh/bin/cluster-mesh serve']);
    expect(values('Slice')).toEqual(['sentropic-mesh.slice']);
    expect(values('WantedBy')).toEqual(['default.target']);
  });

  it('never reaches the sessions or the other module when it stops or runs out of memory', () => {
    expect(values('KillMode')).toEqual(['process']);
    expect(values('OOMPolicy')).toEqual(['continue']);
    // More than the 46 s of a memory that still opens and holds messages.
    expect(values('TimeoutStopSec')).toEqual(['60']);
    // A limit of the unit would be shared by both modules, so messaging puts its own on a scope.
    expect(settings.map(([name]) => name).filter((name) => /^(Memory|CPU|IO|Tasks)/.test(name))).toEqual([]);
    expect(values('Environment')).toContain('"SENTROPIC_MESH_MESSAGING_LIMITS=CPUWeight=1000 MemoryHigh=8G MemoryMax=10G"');
  });

  it('retries a crash without end, but neither a second service nor a setup error', () => {
    expect(values('Restart')).toEqual(['on-failure']);
    expect(values('RestartPreventExitStatus')).toEqual(['2 3']);
    // Zero must be written: without this line, the user manager applies its own limit.
    expect(values('StartLimitIntervalSec')).toEqual(['0']);
    expect(text.indexOf('StartLimitIntervalSec')).toBeLessThan(text.indexOf('[Service]'));
  });

  // It only reads the file: nothing is installed or loaded.
  it.skipIf(spawnSync('systemd-analyze', ['--version']).status !== 0)('is a unit that systemd accepts', () => {
    const home = mkdtempSync(join(tmpdir(), 'mesh-unit-'));
    try {
      for (const name of ['node', 'bin/cluster-mesh']) {
        const file = join(home, '.local/share/sentropic/mesh', name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
      }
      const { status, stderr } = spawnSync('systemd-analyze', ['--user', '--recursive-errors=no', 'verify',
        fileURLToPath(new URL('local/sentropic-mesh.service', assets))],
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: home, XDG_CONFIG_HOME: home } });
      expect([status, stderr]).toEqual([0, '']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('sets nothing that would break messaging or its sessions', () => {
    const forbidden = /^(Private|Protect|Restrict|ReadOnly|Inaccessible|NoNewPrivileges|SystemCall|IPAddress|Capability|UMask|DynamicUser|RootDirectory)/;
    expect(settings.map(([name]) => name).filter((name) => forbidden.test(name))).toEqual([]);
  });

  it('puts the folders of the CLIs on the PATH, but not the Node of the service', () => {
    const path = values('Environment').find((value) => value.startsWith('PATH='))!.slice(5).split(':');
    expect(path).toEqual(expect.arrayContaining(
      ['%h/.local/bin', '%h/.npm-global/bin', '%h/.opencode/bin', '/usr/local/bin', '/usr/bin', '/bin']));
    expect(path.filter((folder) => /nvm|sentropic/.test(folder) || !/^(%h)?\//.test(folder))).toEqual([]);
  });
});

describe.skipIf(!existsSync(assets))('sentropic-remote.service', () => {
  const lines = existsSync(assets) ? readFileSync(new URL('local/sentropic-remote.service', assets), 'utf8').split('\n') : [];

  it('runs Remote alone through h2a and never gives up', () => {
    expect(lines).toEqual(expect.arrayContaining(['ExecStart=/usr/bin/env h2a remote service run', 'Restart=on-failure',
      'StartLimitIntervalSec=0', 'RestartPreventExitStatus=2 3', 'KillMode=process', 'OOMPolicy=continue', 'WantedBy=default.target']));
    expect(lines.indexOf('StartLimitIntervalSec=0')).toBeLessThan(lines.indexOf('[Service]'));
    expect(lines.filter((line) => !line.startsWith('#')).join('\n')).not.toContain('mesh');
  });

  // It only reads the file: nothing is installed or loaded.
  it.skipIf(spawnSync('systemd-analyze', ['--version']).status !== 0)('is a unit that systemd accepts', () => {
    const home = mkdtempSync(join(tmpdir(), 'remote-unit-'));
    try {
      const { status, stderr } = spawnSync('systemd-analyze', ['--user', '--recursive-errors=no', 'verify',
        fileURLToPath(new URL('local/sentropic-remote.service', assets))],
      { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, XDG_RUNTIME_DIR: home, XDG_CONFIG_HOME: home } });
      expect([status, stderr]).toEqual([0, '']);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('local service sources', () => {
  const files = readdirSync(sources).filter((name) => name.endsWith('.ts'))
    .map((name) => [name, readFileSync(new URL(name, sources), 'utf8')] as const);

  it('import only Node built-ins, their own folder and the shared lock and folder sync', () => {
    expect(files).toHaveLength(12);
    const importsOf = (text: string): string[] => [...text.matchAll(/(?:from|import)\s*\(?\s*["']([^"']+)["']/g)].map((match) => match[1]!);
    expect(importsOf('import "one"; export { x } from "two"; import("three")')).toEqual(['one', 'two', 'three']);
    const textOf = (file: string): string => files.find(([name]) => name === file)![1];
    // Five exceptions: the `memory` command loads the memory code when it runs, the stop of `remote` the code of its
    // worker, the follow command the pages-follow code, `cluster enroll` its own code, and the `portfolio` command the portfolio code. Inside a
    // function, an import can only be a dynamic one, so the service and messaging start without them. The rest of those files keeps the rule.
    const command = /\nasync function runMemory\([\s\S]*?\n}\n/.exec(textOf('cli.ts'))![0];
    expect(importsOf(command)).toEqual(['../../memory-host/hook/main.js', '../../memory-host/cli.js', '../../memory-host/attach/index.js']);
    const follow = /\nasync function runPagesFollow\([\s\S]*?\n}\n/.exec(textOf('cli.ts'))![0];
    expect(importsOf(follow)).toEqual(['../pages-follow/command.js']);
    const enroll = /\nasync function runEnroll\([\s\S]*?\n}\n/.exec(textOf('cli.ts'))![0];
    expect(importsOf(enroll)).toEqual(['../cluster-enroll/command.js']);
    const portfolio = /\nasync function runPortfolio\([\s\S]*?\n}\n/.exec(textOf('cli.ts'))![0];
    expect(importsOf(portfolio)).toEqual(['../portfolio/index.js']);
    const stop = /\nexport async function disableRemoteModule\([\s\S]*?\n}\n/.exec(textOf('remote-module.ts'))![0];
    expect(importsOf(stop)).toEqual(['serving-state', 'runner-control', 'runner-detached']
      .map((name) => `./h2a/runtime/remote-agent/${name}.js`));
    // The switch of `remote` reads the stops that its worker obeys. These three files need nothing but Node built-ins.
    const reads = ['../consent/env.js', '../consent/stop-state.js', './h2a/runtime/identity/durable.js'];
    for (const path of reads) {
      const imports = importsOf(readFileSync(new URL(path.replace(/\.js$/, '.ts'), sources), 'utf8'));
      expect([path, imports.filter((name) => !/^node:(fs|path)$/.test(name))]).toEqual([path, []]);
    }
    for (const [name, text] of files) {
      const removed = name === 'cli.ts' ? text.replace(command, '').replace(follow, '').replace(enroll, '').replace(portfolio, '') : text.replace(stop, '');
      const imports = importsOf(removed);
      const others = imports.filter((path) => !/^node:(fs|os|path|url|net|child_process|crypto)$/.test(path)
        && !/^\.\/[a-z-]+\.js$/.test(path) && !/^\.\.\/shared\/(locks|durable|succession-lock)\.js$/.test(path));
      expect([name, others]).toEqual([name, name === 'remote-setting.ts' ? reads : []]);
    }
  });

  it('trust the same filesystems as the shared lock, which does not export its list', () => {
    const lists = [new URL('service.ts', sources), new URL('../shared/locks.ts', sources)]
      .map((file) => /new Set\(\[(0x[^\]]+)\]\)/.exec(readFileSync(file, 'utf8'))?.[1]);
    expect(lists[0]).toBeDefined();
    expect(lists[0]).toBe(lists[1]);
  });

  it('listen on a path only', () => {
    const listens = files.flatMap(([, text]) => text.match(/\.listen\([^,)]*/g) ?? []);
    expect(listens).toEqual(['.listen({ path: socketPath }']);
  });
});
