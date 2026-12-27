import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { satisfiesRange } from '../../src/modules/semver.js';
import { enabled, fixtureDir, read, trainVersion } from './helpers.js';

// The packed candidate installs its embedded platform alongside the same-PR
// contracts release and a registry SDK that satisfies the optional peer range.
const SDK = '@modelcontextprotocol/sdk';
const MESH = '@sentropic/cluster-mesh';
const PLATFORM = '@sentropic/mcp-platform';
const DIR = 'mcp-consumer';
const packedManifest = () => JSON.parse(read(join(fixtureDir(DIR), 'node_modules', MESH, 'package.json')));
const installed = (dir: string, name: string): string => {
  try {
    const pkg = JSON.parse(read(join(fixtureDir(dir), 'node_modules', ...name.split('/'), 'package.json')));
    return typeof pkg.version === 'string' ? pkg.version : 'absent';
  } catch {
    return 'absent';
  }
};

describe.skipIf(!enabled)('mcp tuple', () => {
  it('installs the candidate with the same-PR contracts release', () => {
    const pkg = JSON.parse(read(join(fixtureDir(DIR), 'package.json')));
    expect(Object.keys(pkg.dependencies)).toEqual([MESH, '@sentropic/contracts']);
    expect(installed(DIR, MESH)).toBe(trainVersion('cluster-mesh'));
    expect(installed(DIR, '@sentropic/contracts')).toBe(trainVersion('contracts'));
  });

  it('installs the embedded platform dependency inside the candidate range', () => {
    const pkg = packedManifest();
    const platform = installed(DIR, PLATFORM);
    expect(pkg.dependencies[PLATFORM]).toBe('>=0.4.0 <0.5.0');
    expect(pkg.peerDependencies[PLATFORM]).toBeUndefined();
    expect(platform).toBe(trainVersion('mcp-platform'));
    expect(satisfiesRange(platform, pkg.dependencies[PLATFORM])).toBe(true);
  });

  it('keeps the compatible SDK an optional peer of the packed candidate', () => {
    const pkg = packedManifest();
    expect(pkg.dependencies[SDK]).toBeUndefined();
    expect(pkg.optionalDependencies?.[SDK]).toBeUndefined();
    expect(pkg.peerDependencies[SDK]).toBe('^1.31.0');
    expect(pkg.peerDependenciesMeta[SDK]?.optional).toBe(true);
    expect(satisfiesRange(installed(DIR, SDK), pkg.peerDependencies[SDK])).toBe(true);
  });
});
