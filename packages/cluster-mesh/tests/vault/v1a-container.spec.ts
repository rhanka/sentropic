// V1a container atomic write (erratum r4 section 3, V1a row: atomic visibility
// of the stored container). The write path is exercised through its
// fault-injection seam, so a short, stalled or unflushed write is proven never
// to replace a valid container. Only synthetic content appears here.
import { readFileSync, readdirSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeVaultContainerFile } from '../../src/vault/container.js';

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-vault-container-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const containerPath = (): string => join(directory, 'vault.container');
/** Temporary siblings: the atomic write must never leave one behind. */
const temporaryFiles = (): string[] => readdirSync(directory).filter((name) => name.endsWith('.tmp'));

describe('V1a container atomic write', () => {
  const PREVIOUS = '{"format":"cm-vault-container/v1","marker":"previous"}';
  /** A container-shaped payload several short writes wide. */
  const NEXT = `{"format":"cm-vault-container/v1","marker":"next","filler":"${'a'.repeat(4096)}"}`;

  it('writes every byte when the descriptor accepts only short writes', () => {
    const accepted: number[] = [];
    writeVaultContainerFile(containerPath(), NEXT, {
      write: (handle, buffer, offset, length) => {
        const chunk = Math.min(length, 7);
        accepted.push(chunk);
        return writeSync(handle, buffer, offset, chunk);
      },
    });
    // A single unchecked write would stop here instead of looping to the end.
    expect(accepted.length).toBeGreaterThan(1);
    expect(readFileSync(containerPath(), 'utf8')).toBe(NEXT);
    expect(temporaryFiles()).toEqual([]);
  });

  it('refuses a write that stops making progress and keeps the previous container', () => {
    writeFileSync(containerPath(), PREVIOUS);
    expect(() => writeVaultContainerFile(containerPath(), NEXT, { write: () => 0 })).toThrow();
    expect(readFileSync(containerPath(), 'utf8')).toBe(PREVIOUS);
    expect(temporaryFiles()).toEqual([]);
  });

  it('never publishes a container whose bytes were not flushed first', () => {
    writeFileSync(containerPath(), PREVIOUS);
    let flushes = 0;
    expect(() => writeVaultContainerFile(containerPath(), NEXT, {
      fsync: () => {
        flushes += 1;
        throw new Error('simulated flush failure');
      },
    })).toThrow();
    expect(flushes).toBe(1);
    expect(readFileSync(containerPath(), 'utf8')).toBe(PREVIOUS);
    expect(temporaryFiles()).toEqual([]);
  });

  it('writes a new container owner-only with no temporary file left behind', () => {
    writeVaultContainerFile(containerPath(), NEXT);
    expect(readFileSync(containerPath(), 'utf8')).toBe(NEXT);
    expect(statSync(containerPath()).mode & 0o777).toBe(0o600);
    expect(temporaryFiles()).toEqual([]);
  });
});
