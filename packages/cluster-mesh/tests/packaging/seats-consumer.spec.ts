import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { enabled, fixtureDir, runNode } from './helpers.js';

describe.skipIf(!enabled)('packed workstation catalogue', () => {
  it('starts the installed seat worker, reads a conductor and reuses Git bindings for 60 repositories', () => {
    const source = readFileSync(new URL('./fixtures/packed-seats.mjs', import.meta.url), 'utf8');
    const run = runNode(fixtureDir('remote-consumer'), source);
    console.info('Packed readings of 60 repositories in ms (cold includes worker start):', run.stdout.trim());
    expect(run.status, run.stdout + run.stderr).toBe(0);
  }, 30_000);
});
