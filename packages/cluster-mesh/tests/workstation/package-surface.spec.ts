import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  version: string;
  bin?: Record<string, string>;
  files: readonly string[];
  engines?: { node?: string };
  exports: Record<string, { types?: string; import?: string }>;
};

const EXPECTED_EXPORTS = [
  ['./workstation/profile', 'workstation/profile'],
  ['./workstation/enrolment-client', 'workstation/enrolment-client'],
  ['./workstation/catalogue-privacy', 'workstation/catalogue-privacy'],
  ['./workstation/consent', 'workstation/consent'],
  ['./workstation/link', 'workstation/link'],
  ['./workstation/run-proof', 'workstation/run-proof'],
  ['./workstation/runner', 'workstation/runner'],
  ['./workstation/terminal', 'workstation/terminal'],
  ['./workstation/process-pilot', 'workstation/process-pilot'],
  ['./workstation/lane-pilot', 'workstation/lane-pilot'],
] as const;

describe('cluster-mesh workstation package surface', () => {
  it('declares version 0.47.0 and preserves the node:sqlite engines floor', () => {
    expect(manifest.version).toBe('0.47.0');
    expect(manifest.engines?.node).toBe('>=24.15.0 <25.0.0 || >=25.9.0');
  });

  it('publishes the command of the local service with its unit, its plugin and its guide', () => {
    expect(manifest.bin?.['cluster-mesh']).toBe('./dist/workstation/local/cli.js');
    expect(manifest.files).toEqual(expect.arrayContaining(['assets/local', 'assets/memory-host', 'docs/memory-workstation.md']));
  });

  it('exports every workstation subpath with dist import and types', () => {
    for (const [subpath, dir] of EXPECTED_EXPORTS) {
      expect(manifest.exports[subpath]).toEqual({
        types: `./dist/${dir}/index.d.ts`,
        import: `./dist/${dir}/index.js`,
      });
    }
    expect(manifest.exports['./workstation/consent/tty']).toEqual({
      types: './dist/workstation/consent/tty-posix.d.ts',
      import: './dist/workstation/consent/tty-posix.js',
    });
  });
});
