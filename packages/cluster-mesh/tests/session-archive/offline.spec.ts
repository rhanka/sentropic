// Offline guarantee for Lot 1 (RED 1.1, MAJOR 4). This file imports nothing
// from the module under test at load time: the deny is installed first, then
// the module graph is evaluated inside the guarded window, so import-time
// egress and the built-in bindings it snapshots are covered as well.
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import https, { request as esmHttpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  installNetworkDeny, nonLiteralImports, nonLiteralImportsIn, sessionArchiveGraph,
  sessionArchiveSourceFiles, unauditedBareSpecifiers, withNetworkDeny,
} from './offline-guard.js';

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

  it('denies a built-in ESM binding captured before the deny existed', () => {
    // `esmHttpsRequest` was bound by the static import above, long before any
    // patch. Only re-syncing the built-in ESM exports can route it to the deny.
    const deny = installNetworkDeny();
    try {
      expect(esmHttpsRequest).toBe(https.request);
      expect(() => esmHttpsRequest('https://example.invalid/')).toThrow(/forbidden in Lot 1: https\.request/u);
      expect(deny.attempts).toEqual(['https.request']);
    } finally {
      deny.restore();
    }
    // Restoring must re-sync too, otherwise the stale deny would outlive the
    // guarded window.
    expect(esmHttpsRequest).toBe(https.request);
  });

  it('reaches audited built-ins only and holds no run-time import', () => {
    // A bare specifier outside the allowlist would be an edge the static walk
    // cannot audit, so it must not exist at all.
    expect(unauditedBareSpecifiers(sessionArchiveGraph().bare)).toEqual([]);
    // The graph walk has to reach every file on disk, otherwise a source could
    // sit outside both scans.
    expect(sessionArchiveGraph().files).toEqual(sessionArchiveSourceFiles());
    expect(nonLiteralImports()).toEqual([]);
  });

  it('scans nested directories, not a single directory listing', async () => {
    const work = await mkdtemp(join(tempBase, 'sa-l1-nested-'));
    tempDirs.push(work);
    const nested = join(work, 'nested', 'deep');
    await mkdir(nested, { recursive: true });
    const dynamic = join(nested, 'loader.ts');
    const literal = join(nested, 'plain.ts');
    await writeFile(dynamic, 'export const load = (name: string) => import(name);\n');
    await writeFile(literal, "export { readFileSync } from 'node:fs';\n");
    // A shallow listing of the root would return neither file.
    expect(nonLiteralImportsIn([dynamic, literal])).toEqual([dynamic]);
  });
});
