// Package surface for session-archive (MAJOR 13): the CLI is reachable from a
// shell, the module is a subpath export, and the Node floor matches
// node:sqlite. The root barrel must never pull it into every consumer.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as {
  exports: Record<string, { types?: string; import?: string }>;
  bin?: Record<string, string>;
  engines?: { node?: string };
};
const barrel = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');

describe('session-archive package surface', () => {
  it('publishes the module as a subpath export, not through the root barrel', () => {
    expect(manifest.exports['./session-archive']).toEqual({
      types: './dist/session-archive/index.d.ts',
      import: './dist/session-archive/index.js',
    });
    expect(barrel).not.toMatch(/session-archive/u);
  });

  it('ships a bin that sets an exit code and declares the node:sqlite floor', () => {
    expect(manifest.bin?.['session-archive']).toBe('./dist/session-archive/bin.js');
    // 24.15.0 is the first Node 24 release whose node:sqlite is 3.51.3, the floor
    // the ownership engine refuses below; 25.8.0 is still 3.51.2.
    expect(manifest.engines?.node).toBe('>=24.15.0 <25.0.0 || >=25.9.0');
    const bin = readFileSync(new URL('../../src/session-archive/bin.ts', import.meta.url), 'utf8');
    expect(bin.startsWith('#!/usr/bin/env node')).toBe(true);
    expect(bin).toMatch(/process\.exitCode = await runSessionArchiveCli/u);
    expect(bin).not.toMatch(/process\.exit\(/u);
  });
});
