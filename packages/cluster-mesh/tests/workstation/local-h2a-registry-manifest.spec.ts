/**
 * F6 (P13): `registryPackageManifestText` must not stay `""` until some
 * manifest property is touched. A primitive string export cannot trap
 * its own read, so the manifest (re)loads at host-path registration:
 * any read after registration — text first, in either wiring order —
 * sees the exact file bytes upstream exported eagerly.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'registry-manifest-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const PORTS = '../../src/workstation/local/h2a/inject-ports.js';
const MANIFEST = '../../src/workstation/local/h2a/registry/manifest.js';
type PortsModule = typeof import('../../src/workstation/local/h2a/inject-ports.js');
type ManifestModule = typeof import('../../src/workstation/local/h2a/registry/manifest.js');

const ENTRIES_TEXT = JSON.stringify(
  { format: 'sentropic.registry-package/v1', entries: [{ id: 'fixture.entry' }] },
  null,
  2,
);

function writeHostRoot(): string {
  const hostRoot = mkdtempSync(join(scratch, 'host-'));
  mkdirSync(join(hostRoot, 'registry'), { recursive: true });
  writeFileSync(join(hostRoot, 'registry', 'entries.v1.json'), ENTRIES_TEXT);
  return hostRoot;
}

describe('registry manifest text loads on read (F6)', () => {
  it('P9 order (register, then import): text-first read returns the file bytes', async () => {
    vi.resetModules();
    const ports = (await import(PORTS)) as PortsModule;
    ports.registerHostPaths(ports.hostPathsFromPackageRoot(writeHostRoot()));
    const manifest = (await import(MANIFEST)) as ManifestModule;
    // Read the TEXT before touching any manifest property.
    expect(manifest.registryPackageManifestText).toBe(ENTRIES_TEXT);
    expect(manifest.registryPackageManifest.entries).toEqual([{ id: 'fixture.entry' }]);
  });

  it('import-first order: registration loads the text before any manifest access', async () => {
    vi.resetModules();
    const ports = (await import(PORTS)) as PortsModule;
    const manifest = (await import(MANIFEST)) as ManifestModule;
    expect(manifest.registryPackageManifestText).toBe('');
    ports.registerHostPaths(ports.hostPathsFromPackageRoot(writeHostRoot()));
    expect(manifest.registryPackageManifestText).toBe(ENTRIES_TEXT);
    expect(manifest.registryPackageManifest.format).toBe('sentropic.registry-package/v1');
  });
});
