import { existsSync, readdirSync, readFileSync } from 'node:fs';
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
    expect(Number(values('TimeoutStopSec')[0])).toBe(15);
    // A limit of the unit would be shared by both modules, so messaging puts its own on a scope.
    expect(settings.map(([name]) => name).filter((name) => /^(Memory|CPU|IO|Tasks)/.test(name))).toEqual([]);
    expect(values('Environment')).toContain('"SENTROPIC_MESH_MESSAGING_LIMITS=CPUWeight=1000 MemoryHigh=8G MemoryMax=10G"');
  });

  it('retries a crash, but neither a second service nor a setup error', () => {
    expect(values('Restart')).toEqual(['on-failure']);
    expect(values('RestartPreventExitStatus')).toEqual(['2 3']);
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

describe('local service sources', () => {
  const files = readdirSync(sources).filter((name) => name.endsWith('.ts'))
    .map((name) => [name, readFileSync(new URL(name, sources), 'utf8')] as const);

  it('import only Node built-ins, their own folder and the shared lock', () => {
    expect(files).toHaveLength(9);
    for (const [name, text] of files) {
      const imports = [...text.matchAll(/(?:from|import)\s*\(?\s*'([^']+)'/g)].map((match) => match[1]!);
      const others = imports.filter((path) => !/^node:(fs|os|path|url|net|child_process)$/.test(path)
        && !/^\.\/[a-z-]+\.js$/.test(path) && path !== '../shared/locks.js');
      expect([name, others]).toEqual([name, []]);
    }
  });

  it('listen on a path only', () => {
    const listens = files.flatMap(([, text]) => text.match(/\.listen\([^,)]*/g) ?? []);
    expect(listens).toEqual(['.listen({ path: socketPath }']);
  });
});
