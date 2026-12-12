// V1a vault storage, ownership under fault injection: a claim is released on
// every unsuccessful open, including an exception thrown after it was taken.
// The two injected faults are the ones this code can actually hit: a sidecar
// descriptor that cannot be closed, and a publication that throws. An escaping
// exception is observed instead of being asserted away, so one failure shows
// both halves of the finding: the throw and the claim it stranded. Only
// synthetic identifiers and key material appear here.
import { closeSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createVaultContainerFile, vaultContainerLockPath } from '../../src/vault/container.js';
import { VAULT_KEY_BYTES } from '../../src/vault/seal.js';
import { openVaultStore } from '../../src/vault/store.js';

vi.mock(import('node:fs'), async (importOriginal) => {
  const fs = await importOriginal();
  return { ...fs, closeSync: vi.fn(fs.closeSync) };
});

vi.mock(import('../../src/vault/container.js'), async (importOriginal) => {
  const container = await importOriginal();
  return { ...container, createVaultContainerFile: vi.fn(container.createVaultContainerFile) };
});

/** Synthetic key material only: never a real vault key. */
const SYNTHETIC_VMK = new Uint8Array(VAULT_KEY_BYTES).fill(0x2a);

let directory = '';
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'cm-vault-ownership-'));
});
afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

const containerPath = (): string => join(directory, 'vault.container');

/** One open reduced to its outcome: a thrown exception is a different result
 * from a typed refusal, and both are recorded rather than propagated. */
const observeOpen = (run: () => ReturnType<typeof openVaultStore>): { readonly thrown: boolean; readonly code: string } => {
  try {
    const opened = run();
    if (!opened.ok) return { thrown: false, code: opened.code };
    opened.store.close();
    return { thrown: false, code: 'ok' };
  } catch {
    return { thrown: true, code: 'threw' };
  }
};

const create = (vaultId: string) =>
  observeOpen(() => openVaultStore({ filePath: containerPath(), create: { vaultId, vmk: SYNTHETIC_VMK } }));

describe('V1a vault ownership under fault injection', () => {
  it('releases the claim when the publication throws after it was taken', () => {
    vi.mocked(createVaultContainerFile).mockImplementationOnce(() => {
      throw new Error('injected publication fault');
    });
    const first = create('vault-synthetic-30');
    // The failed open must leave no claim behind: a fresh enrollment has to
    // succeed instead of being refused as a container already in use.
    const next = create('vault-synthetic-31');
    expect({ first, next }).toEqual({
      first: { thrown: false, code: 'STORE_UNAVAILABLE' },
      next: { thrown: false, code: 'ok' },
    });
  });

  it('drops the sidecar claim when its own descriptor cannot be closed', () => {
    vi.mocked(closeSync).mockImplementationOnce(() => {
      throw new Error('injected close fault');
    });
    const first = create('vault-synthetic-32');
    // A claim file that outlives the failure would refuse every later open of
    // this container, so it has to be gone with the failed acquisition.
    const leftover = existsSync(vaultContainerLockPath(containerPath()));
    const next = create('vault-synthetic-33');
    expect({ first, leftover, next }).toEqual({
      first: { thrown: false, code: 'STORE_UNAVAILABLE' },
      leftover: false,
      next: { thrown: false, code: 'ok' },
    });
  });
});
