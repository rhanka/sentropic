// Offline guarantee for Lot 1 (RED 1.1, MAJOR 4). This file imports nothing
// from the module under test at load time: the deny is installed first, then
// the module graph is evaluated inside the guarded window, so import-time
// egress and the built-in bindings it snapshots are covered as well.
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nonLiteralImports, sessionArchiveGraph, unauditedBareSpecifiers, withNetworkDeny } from './offline-guard.js';

const tempBase = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();
const tempDirs: string[] = [];
afterEach(async () => {
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('offline guarantee (MAJOR 4)', () => {
  it('evaluates the module and registers with every egress primitive denied', async () => {
    const work = await mkdtemp(join(tempBase, 'sa-l1-offline-'));
    tempDirs.push(work);
    const denied = await withNetworkDeny(async () => {
      const { registerLegacyArchives } = await import('../../src/session-archive/register.js');
      const { parseLegacyAdoptionManifest } = await import('../../src/session-archive/manifest.js');
      const { runbookManifestText } = await import('./runbook-fixture.js');
      const report = await registerLegacyArchives({
        manifest: parseLegacyAdoptionManifest(runbookManifestText()),
        stateDir: join(work, 'state'),
      });
      expect(report.networkCalls).toBe(0);
      return report;
    });
    expect(denied.attempts).toEqual([]);
    expect(denied.result.persisted).toBe(true);
    expect(denied.result.archives).toHaveLength(4);
  });

  it('reaches audited built-ins only and holds no run-time import', () => {
    // A bare specifier outside the allowlist would be an edge the static walk
    // cannot audit, so it must not exist at all.
    expect(unauditedBareSpecifiers(sessionArchiveGraph().bare)).toEqual([]);
    expect(nonLiteralImports()).toEqual([]);
  });
});
