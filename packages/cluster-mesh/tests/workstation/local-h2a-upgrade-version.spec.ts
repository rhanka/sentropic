/**
 * T3 (P13): version self-location must never return a foreign package's
 * version. The detached boot-upgrade worker runs from cluster-mesh's
 * dist inside the host's node_modules and can never be registered, so
 * `currentCliVersion()` must self-locate the `@sentropic/h2a` ancestor
 * by NAME (deep walk), and `runBootUpgrade` must treat an unknown own
 * version as `version_unknown` instead of a permanent phantom upgrade.
 *
 * The worker case spawns the REAL emitted `boot-worker.js` in a fixture
 * thin layout with a pre-seeded fresh upgrade cache (no network).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  hostPathsFromPackageRoot,
  registerHostPaths,
  resetInjectionsForTesting,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { prefixLayout } from '../../src/workstation/local/h2a/runtime/handover/authority.js';
import { publishState } from '../../src/workstation/local/h2a/runtime/handover/state.js';
import {
  currentCliVersion,
  defaultUpgradeRuntime,
  describeBootUpgrade,
  resolveH4ManagedRoot,
  runBootUpgrade,
  upgradeCachePath,
} from '../../src/workstation/local/h2a/runtime/upgrade/index.js';

const here = dirname(fileURLToPath(import.meta.url));
const packageRoot = join(here, '..', '..');
const packageTmp = join(packageRoot, 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'upgrade-version-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
afterEach(() => resetInjectionsForTesting());

const HOST_VERSION = '0.98.13-rc.17';

describe('currentCliVersion never borrows a foreign version (T3)', () => {
  it('unregistered in this tree it is 0.0.0, not cluster-mesh 0.48.0', () => {
    expect(currentCliVersion()).toBe('0.0.0');
  });

  it('a registered host root reports the h2a version by name', () => {
    const hostRoot = mkdtempSync(join(scratch, 'host-'));
    writeFileSync(
      join(hostRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/h2a', version: '9.9.9-fixture' }),
    );
    registerHostPaths(hostPathsFromPackageRoot(hostRoot));
    expect(currentCliVersion()).toBe('9.9.9-fixture');
  });

  it('runBootUpgrade refuses to compare an unknown version', () => {
    const store = mkdtempSync(join(scratch, 'store-'));
    const result = runBootUpgrade({ root: store, ttlMs: 60_000, mode: 'check' });
    expect(result).toMatchObject({ completed: false, reason: 'version_unknown', current: '0.0.0' });
  });

  it('version_unknown stays quiet in auto mode (P13-5)', () => {
    expect(
      describeBootUpgrade({ mode: 'auto', completed: false, reason: 'version_unknown', current: '0.0.0' }),
    ).toBeNull();
  });
});

describe('managed-root derivation from the moved worker (P13-1)', () => {
  const uid = process.getuid!();
  const prefix = join(scratch, 'npm-prefix');
  const hostRoot = join(prefix, 'lib', 'node_modules', '@sentropic', 'h2a');
  const managedRoot = join(prefix, 'h2a-managed', String(uid));
  const workerPath = join(
    prefix,
    'lib/node_modules/@sentropic/cluster-mesh/dist/workstation/local/h2a/runtime/upgrade/boot-worker.js',
  );
  let savedEnv: string | undefined;
  let savedFetch: typeof defaultUpgradeRuntime.fetchLatest;

  beforeAll(() => {
    savedEnv = process.env.H2A_MANAGED_ROOT;
    delete process.env.H2A_MANAGED_ROOT;
    mkdirSync(hostRoot, { recursive: true });
    mkdirSync(managedRoot, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(hostRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/h2a', version: HOST_VERSION }),
    );
    const layout = prefixLayout(prefix, prefix, uid);
    publishState(
      join(managedRoot, 'installation.json'),
      {
        schemaVersion: 1,
        prefixId: layout.prefixId,
        canonicalPrefix: layout.canonicalPrefix,
        uid,
        managedRoot: layout.managedRoot,
      },
      'installation',
    );
    expect(layout.managedRoot).toBe(managedRoot);
    // No network in the auto pass: latest stays unresolvable.
    savedFetch = defaultUpgradeRuntime.fetchLatest;
    defaultUpgradeRuntime.fetchLatest = () => undefined;
  });

  afterAll(() => {
    defaultUpgradeRuntime.fetchLatest = savedFetch;
    if (savedEnv === undefined) delete process.env.H2A_MANAGED_ROOT;
    else process.env.H2A_MANAGED_ROOT = savedEnv;
  });

  it('derives the managed root from the registered host root (no env override)', () => {
    registerHostPaths(hostPathsFromPackageRoot(hostRoot));
    expect(resolveH4ManagedRoot(workerPath)).toBe(managedRoot);
  });

  it('auto mode reaches the managed store instead of managed_installation_absent', () => {
    registerHostPaths(hostPathsFromPackageRoot(hostRoot));
    const store = mkdtempSync(join(scratch, 'auto-store-'));
    const result = runBootUpgrade({ root: store, ttlMs: 60_000, mode: 'auto', workerPath });
    expect(result.reason).not.toBe('managed_installation_absent');
    expect(result.reason).not.toBe('version_unknown');
    expect(result).toMatchObject({ completed: false, reason: 'target_unresolvable', current: HOST_VERSION });
  });

  it('control: a host root outside the npm layout stays managed_installation_absent', () => {
    const looseRoot = mkdtempSync(join(scratch, 'loose-host-'));
    writeFileSync(
      join(looseRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/h2a', version: HOST_VERSION }),
    );
    registerHostPaths(hostPathsFromPackageRoot(looseRoot));
    expect(resolveH4ManagedRoot(workerPath)).toBeUndefined();
    const store = mkdtempSync(join(scratch, 'auto-store-loose-'));
    const result = runBootUpgrade({ root: store, ttlMs: 60_000, mode: 'auto', workerPath });
    expect(result).toMatchObject({ completed: false, reason: 'managed_installation_absent', current: HOST_VERSION });
  });
});

describe('the real detached boot worker in a thin layout (T3)', () => {
  const hostRoot = join(scratch, 'thin-host');
  const cmRoot = join(hostRoot, 'node_modules', '@sentropic', 'cluster-mesh');
  const distRoot = join(cmRoot, 'dist');
  const worker = join(distRoot, 'workstation/local/h2a/runtime/upgrade/boot-worker.js');
  const storeRoot = join(scratch, 'thin-store');

  beforeAll(() => {
    mkdirSync(cmRoot, { recursive: true });
    mkdirSync(storeRoot, { recursive: true });
    // The thin host root (what the deep name-matched walk must find)...
    writeFileSync(
      join(hostRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/h2a', version: HOST_VERSION }),
    );
    // ...past cluster-mesh's own manifest (what the old fallback returned).
    writeFileSync(
      join(cmRoot, 'package.json'),
      JSON.stringify({ name: '@sentropic/cluster-mesh', version: '0.48.0', type: 'module' }),
    );

    const config = ts.readConfigFile(join(packageRoot, 'tsconfig.json'), ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
    const srcRoot = join(packageRoot, 'src');
    const upgradeDir = join(srcRoot, 'workstation/local/h2a/runtime/upgrade');
    const entries = [
      join(upgradeDir, 'index.ts'),
      join(upgradeDir, 'boot-worker.js'),
      join(upgradeDir, 'image-entry.js'),
      join(upgradeDir, 'image-execution.js'),
    ].filter((entry) => existsSync(entry));
    const program = ts.createProgram(entries, {
      ...parsed.options,
      outDir: distRoot,
      rootDir: srcRoot,
      declaration: false,
      declarationMap: false,
      sourceMap: false,
      noEmit: false,
      noEmitOnError: false,
      incremental: false,
      composite: false,
    });
    program.emit();
    expect(existsSync(worker), 'tsc emit of the real boot-worker').toBe(true);
  }, 120_000);

  function runWorker(latest: string) {
    writeFileSync(
      upgradeCachePath(storeRoot),
      JSON.stringify({ checkedAt: Date.now(), latest }),
    );
    return spawnSync(process.execPath, [worker, storeRoot, '60000', 'check'], {
      encoding: 'utf8',
      timeout: 30_000,
    });
  }

  it('reports already-current when the cache latest equals the h2a version', () => {
    const run = runWorker(HOST_VERSION);
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).not.toContain('available');
    expect(run.stderr).not.toContain('0.48.0');
  }, 60_000);

  it('names the h2a version (not 0.48.0) when a newer release exists', () => {
    const run = runWorker('0.99.0');
    expect(run.status, run.stderr).toBe(0);
    expect(run.stderr).toContain(`h2a 0.99.0 available (current ${HOST_VERSION})`);
  }, 60_000);
});
