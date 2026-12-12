// V1a vault storage, nonregular container paths: a path that is not a regular
// file must be refused without waiting for a peer. A FIFO opened for reading
// blocks until a writer appears, which would freeze the synchronous store and
// hold its ownership claim forever, so the refusal has to come from the
// nonblocking open followed by the descriptor check. Only synthetic content
// appears here.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openVaultStore } from '../../src/vault/store.js';

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-vault-nonregular-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const containerPath = (): string => join(directory, 'vault.container');

describe('V1a vault storage nonregular container paths', () => {
  it('refuses a FIFO instead of blocking until a writer appears', () => {
    execFileSync('mkfifo', [containerPath()]);
    expect(statSync(containerPath()).isFIFO()).toBe(true);
    // No writer exists on this FIFO: a blocking read-only open would never
    // return, so the only observable evidence of the fix is that the refusal
    // arrives at all. The test's own timeout is the bound.
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({
      ok: false, code: 'CONTAINER_INVALID',
    });
    // The refused path left no claim behind: a second attempt is refused for
    // the same reason and not as a container already in use.
    expect(openVaultStore({ filePath: containerPath() })).toMatchObject({
      ok: false, code: 'CONTAINER_INVALID',
    });
  });
});
