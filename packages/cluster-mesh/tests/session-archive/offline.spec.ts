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
  installNetworkDeny, moduleGraphFrom, nonLiteralImports, nonLiteralImportsIn, sessionArchiveGraph,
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

  it('reads module edges from the syntax, never from text', async () => {
    const work = await mkdtemp(join(tempBase, 'sa-l1-syntax-'));
    tempDirs.push(work);
    const noise = join(work, 'noise.ts');
    // Both forms appear only inside a comment and a string literal: a text
    // scanner reports them, a syntax scanner cannot (MAJOR 4).
    await writeFile(noise, '// import(name) is not an import\nexport const text = "require(name)";\n');
    expect(nonLiteralImportsIn([noise])).toEqual([]);
    const computed = join(work, 'computed.ts');
    await writeFile(computed, 'export const load = (name: string) => import(name);\n');
    expect(nonLiteralImportsIn([computed])).toEqual([computed]);
    const literal = join(work, 'literal.ts');
    await writeFile(literal, "export const fs = await import('node:fs');\n");
    expect(nonLiteralImportsIn([literal])).toEqual([]);
  });

  it('discovers a nested graph recursively from its entry point', async () => {
    const work = await mkdtemp(join(tempBase, 'sa-l1-graph-'));
    tempDirs.push(work);
    const deep = join(work, 'nested', 'deep');
    await mkdir(deep, { recursive: true });
    const entry = join(work, 'entry.ts');
    const middle = join(work, 'nested', 'middle.ts');
    const loader = join(deep, 'loader.ts');
    const leaf = join(deep, 'leaf.ts');
    await writeFile(entry, "export * from './nested/middle.js';\n");
    await writeFile(middle, "export * from './deep/loader.js';\n");
    await writeFile(loader, "import { leaf } from './leaf.js';\nexport const load = (name: string) => import(name);\n");
    await writeFile(leaf, 'export const leaf = 1;\n');
    const graph = moduleGraphFrom(entry);
    // Discovery follows relative specifiers through every directory level: a
    // single listing of the entry's directory sees neither nested file.
    expect(graph.files).toEqual([entry, middle, loader, leaf].sort());
    expect(graph.nonLiteral).toEqual([loader]);
    expect(graph.bare).toEqual([]);
  });
});
