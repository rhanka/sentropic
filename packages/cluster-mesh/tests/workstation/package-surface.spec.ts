import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
  engines?: { node?: string };
  exports: Record<string, { types?: string; import?: string }>;
};

const EXPECTED_EXPORTS = [
  ['./workstation/profile', 'workstation/profile'],
  ['./workstation/enrolment-client', 'workstation/enrolment-client'],
  ['./workstation/catalogue-privacy', 'workstation/catalogue-privacy'],
  ['./workstation/consent', 'workstation/consent'],
  ['./workstation/terminal', 'workstation/terminal'],
  ['./workstation/process-pilot', 'workstation/process-pilot'],
] as const;

// PR #1293 return-flow subpaths: flat dist files (not per-directory index).
const EXPECTED_RETURN_FLOW_EXPORTS = [
  ['./messaging/sqlite', './dist/messaging/sqlite'],
  ['./messaging/postgres', './dist/messaging/postgres'],
  ['./dossier-return', './dist/dossier-return/index'],
  ['./dossier-return/sqlite', './dist/dossier-return/sqlite'],
  ['./dossier-return/postgres', './dist/dossier-return/postgres'],
] as const;

describe('cluster-mesh workstation package surface', () => {
  it('declares version >= 0.33.0 and preserves the node:sqlite engines floor', () => {
    const match = /^(\d+)\.(\d+)\.(\d+)/.exec(manifest.version);
    expect(match).not.toBeNull();
    const [, major, minor] = match!.map(Number);
    expect(major > 0 || (major === 0 && minor >= 33)).toBe(true);
    expect(manifest.engines?.node).toBe('>=24.15.0 <25.0.0 || >=25.9.0');
  });

  it('exports every PR-S-CM1 workstation subpath with dist import and types', () => {
    for (const [subpath, dir] of EXPECTED_EXPORTS) {
      expect(manifest.exports[subpath]).toEqual({
        types: `./dist/${dir}/index.d.ts`,
        import: `./dist/${dir}/index.js`,
      });
    }
  });

  it('exports every PR #1293 return-flow subpath with dist import and types', () => {
    for (const [subpath, distBase] of EXPECTED_RETURN_FLOW_EXPORTS) {
      expect(manifest.exports[subpath]).toEqual({
        types: `${distBase}.d.ts`,
        import: `${distBase}.js`,
      });
    }
  });
});
