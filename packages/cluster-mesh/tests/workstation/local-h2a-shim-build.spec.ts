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
 * sends no version header and announces `unknown` where a version is
 * mandatory (E1), instead of a wrong one. The managed-image branch is
 * untouched.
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
import { validate } from '../../src/workstation/local/h2a/runtime/handover/formats.js';
import { announcedShimVersion, shimBuildInfo } from '../../src/workstation/local/h2a/runtime/handover/shim-build.js';
import { detectBridgeVersionSkew } from '../../src/workstation/local/h2a/runtime/mcp-version-alignment.js';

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

// E1: `npm i -g` replaces the h2a directory while a bridge starts, so its
// version can be unreadable. Registration and handshake must still work,
// and the unknown version must never be reported as the installed one.
describe('an unreadable bridge version is announced as unknown (E1)', () => {
  const hash = `sha256:${'a'.repeat(64)}`;
  const advertisement = (shimVersion: string | undefined) => ({
    attachmentId: 'fixture-attachment',
    shimVersion,
    shimBuildId: 'npm-unmanaged',
    shimProcessIdentity: {
      machineId: 'b'.repeat(32),
      bootId: '11111111-1111-4111-8111-111111111111',
      pidNamespace: '4026531836',
      nsNet: '4026531840',
      pid: 123,
      startTime: 456,
    },
    attachmentProtocol: 1,
    handoverProtocol: 1,
    downstreamProtocolVersion: '2025-06-18',
    servedDescriptorDigest: hash,
    servedContractDigest: hash,
    supportedCheckpointVersions: [1],
    capabilities: { listChanged: true, attachTransfer: true, admissionProof: true, transportResume: true },
    clientQualification: { profileId: 'linux-x64-node22' },
  });

  it('the registration advertisement validates with the announced version', () => {
    const info = shimBuildInfo();
    expect(info.packageVersion).toBeUndefined();
    expect(announcedShimVersion(info)).toBe('unknown');
    expect(() => validate('shimInventoryItem', advertisement(announcedShimVersion(info)))).not.toThrow();
    expect(() => validate('shimInventoryItem', advertisement(''))).toThrow(/invalid_format/);
  });

  it('a readable version is announced unchanged', () => {
    registerHostPaths(hostPathsFromPackageRoot(
      fixtureHost({ name: '@sentropic/h2a', version: '9.9.9-c1-fixture' }),
    ));
    expect(announcedShimVersion(shimBuildInfo())).toBe('9.9.9-c1-fixture');
  });

  it.each(['9.9.9-c1-fixture', 'unknown', undefined])(
    'unknown never counts as identical to installed %s',
    (installed) => {
      const drift = detectBridgeVersionSkew(
        [{ attachmentId: 'fixture-attachment', shimVersion: announcedShimVersion(shimBuildInfo()) }],
        installed,
      );
      expect(drift).toHaveLength(1);
      expect(drift[0]).toMatchObject({ bridgeVersion: 'unknown', reason: 'unknown' });
    },
  );
});
