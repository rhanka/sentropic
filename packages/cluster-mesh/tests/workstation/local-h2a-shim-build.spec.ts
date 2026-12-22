/**
 * C1 (REVIEW-rc18port D3 correction): the shim build version is the
 * injected host's own version, read from `<packageRoot>/package.json`
 * (`@sentropic/h2a`) through `tryGetH2aPackageRoot()`. This package no
 * longer compiles in an h2a version: the compiled copy (`0.98.13-rc.17`)
 * went stale at every h2a bump and failed the thin host's descriptor
 * check on rc.18 and rc.19 alike. `shim-bridge.js` announces this value
 * as the `x-h2a-bridge-version` header and as `serverInfo.version`.
 *
 * Without a registered host root — or with a root whose manifest is
 * not `@sentropic/h2a` — the version stays undefined, so the bridge
 * announces no version (central reports it as unknown) instead of a
 * wrong one. The managed-image branch is untouched.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  hostPathsFromPackageRoot,
  registerHostPaths,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { shimBuildInfo } from '../../src/workstation/local/h2a/runtime/handover/shim-build.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'shim-build-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

function fixtureHost(manifest: Record<string, unknown> | null): string {
  const root = mkdtempSync(join(scratch, 'host-'));
  mkdirSync(join(root, 'registry'), { recursive: true });
  writeFileSync(
    join(root, 'registry', 'entries.v1.json'),
    JSON.stringify({ format: 'sentropic.registry-package/v1', entries: [] }),
  );
  if (manifest !== null) writeFileSync(join(root, 'package.json'), JSON.stringify(manifest));
  return root;
}

describe('shim build version comes from the injected host (C1)', () => {
  it('without a registered host root the version is undefined, never a compiled copy', () => {
    const info = shimBuildInfo();
    expect(info.buildId).toBe('npm-unmanaged');
    expect(info.packageVersion).toBeUndefined();
  });

  it('with a host fixture at another version the build carries the host version', () => {
    registerHostPaths(hostPathsFromPackageRoot(
      fixtureHost({ name: '@sentropic/h2a', version: '9.9.9-c1-fixture' }),
    ));
    const info = shimBuildInfo();
    expect(info.buildId).toBe('npm-unmanaged');
    expect(info.packageVersion).toBe('9.9.9-c1-fixture');
  });

  it('a root whose manifest is not @sentropic/h2a announces no version', () => {
    registerHostPaths(hostPathsFromPackageRoot(
      fixtureHost({ name: '@sentropic/other', version: '9.9.9-c1-fixture' }),
    ));
    expect(shimBuildInfo().packageVersion).toBeUndefined();
  });

  it('a root without a manifest announces no version', () => {
    registerHostPaths(hostPathsFromPackageRoot(fixtureHost(null)));
    expect(shimBuildInfo().packageVersion).toBeUndefined();
  });
});
