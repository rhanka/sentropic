/**
 * D2 (F5 / P12): the Focus build worker is a fresh Node process with an
 * empty injection registry. The manager must spawn it with
 * `node --import <workerPreload>` so the host seams are registered there.
 * This test spawns a REAL worker process; the probe worker fails unless
 * the preload ran first.
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { FocusBuildManager } from '../../src/workstation/local/h2a/runtime/mcp/focus-jobs.js';

const here = dirname(fileURLToPath(import.meta.url));
const probeDir = join(here, 'fixtures', 'focus-worker-probe');
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'focus-worker-preload-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function runOnce(withPreload: boolean) {
  const stateRoot = mkdtempSync(join(scratch, 'state-'));
  const manager = new FocusBuildManager({
    stateRoot,
    workerScript: join(probeDir, 'worker.mjs'),
    ...(withPreload ? { workerPreload: join(probeDir, 'preload.mjs') } : {}),
  });
  try {
    const submitted = manager.submit({ workspaceRoot: scratch, input: 'dossier.json', options: {} });
    if (!submitted.ok) return submitted;
    return await manager.getResult(submitted.jobId, 15_000);
  } finally {
    await manager.close();
  }
}

describe('Focus worker preload (D2)', () => {
  it('a real worker process sees the preload registrations', async () => {
    const result = await runOnce(true);
    expect(result.ok).toBe(true);
  }, 30_000);

  it('without a preload the same real worker reports it missing', async () => {
    const result = await runOnce(false);
    expect(result.ok).toBe(false);
  }, 30_000);
});
