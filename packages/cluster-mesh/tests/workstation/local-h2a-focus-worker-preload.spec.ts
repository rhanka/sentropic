/**
 * D2 (F5 / P12): the Focus build worker is a fresh Node process with an
 * empty injection registry. The manager must spawn it with
 * `node --import <workerPreload>` so the host seams are registered there.
 * The first block spawns a probe worker; the second (N1, P13) spawns the
 * REAL focus-worker against the REAL injection registry, wired only the
 * way the thin host wires it: `registerHostPaths(hostPathsFromPackageRoot(root))`
 * and no manager option — the package must derive the preload by itself.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  hostPathsFromPackageRoot,
  registerFocusArtifactChecker,
  registerHostPaths,
  resetInjectionsForTesting,
  type FocusArtifactCheckPort,
} from '../../src/workstation/local/h2a/inject-ports.js';
import { handleH2aFocusCheck, handleH2aFocusSubmitBuild } from '../../src/workstation/local/h2a/runtime/mcp/focus.js';
import { FOCUS_WORKER_RESULT_MARKER, FocusBuildManager } from '../../src/workstation/local/h2a/runtime/mcp/focus-jobs.js';

const here = dirname(fileURLToPath(import.meta.url));
const probeDir = join(here, 'fixtures', 'focus-worker-probe');
const packageTmp = join(here, '..', '..', 'tmp');
mkdirSync(packageTmp, { recursive: true });
const scratch = mkdtempSync(join(packageTmp, 'focus-worker-preload-'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
// Focus tools reject workspaces under /tmp, where the container runs this package.
const workspaces = mkdtempSync(join(existsSync('/dev/shm') ? '/dev/shm' : packageTmp, 'focus-workspaces-'));
afterAll(() => rmSync(workspaces, { recursive: true, force: true }));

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

describe('Focus host check transport', () => {
  const host = hostPathsFromPackageRoot(join(scratch, 'check-host'));
  const workspace = join(realpathSync(workspaces), 'check-workspace');
  const docs = join(workspace, 'docs');
  const input = join(workspace, 'linked.json');
  const previousManifest = join(workspace, 'manifest.json');
  const versionStatus = () => ({ servedVersion: '1.0.0', installedVersion: '1.1.0' });

  beforeAll(() => {
    mkdirSync(host.focusKitDir, { recursive: true });
    mkdirSync(docs, { recursive: true });
    writeFileSync(join(docs, 'dossier.json'), '{}');
    symlinkSync('docs/dossier.json', input);
    writeFileSync(previousManifest, '{"revisionSeq":1}');
    writeFileSync(join(host.focusKitDir, 'validator.mjs'), `
      export const checkFocusArtifact = (document, options) => ({
        ok: true, documentType: 'report', schemaId: 'fixture', bindingName: 'fixture',
        documentDigest: JSON.stringify(options ?? {}, (_, value) => value ?? null),
        bytes: 2, anchors: [], retiredRefs: [],
        revisionSeq: 2, warnings: ['Host check warning']
      });
    `);
  });
  beforeEach(() => registerHostPaths(host));
  afterEach(() => resetInjectionsForTesting());

  it('passes both options to the registered checker without a host validator file', async () => {
    registerHostPaths(hostPathsFromPackageRoot(join(scratch, 'host-without-validator')));
    const checker = vi.fn<FocusArtifactCheckPort['checkFocusArtifact']>(() => ({
      ok: true, documentType: 'decision', schemaId: 'fixture', bindingName: 'fixture',
      documentDigest: 'registered-checker', bytes: 2, anchors: [], retiredRefs: [],
      revisionSeq: 2, warnings: ['Registered checker warning'],
    }));
    registerFocusArtifactChecker(checker);

    const result = await handleH2aFocusCheck({ input, previousManifest }, workspace, versionStatus);
    expect(checker).toHaveBeenCalledExactlyOnceWith({}, { imageBaseDir: docs, previousManifest: { revisionSeq: 1 } });
    expect(result).toMatchObject({ ok: true, documentDigest: 'registered-checker' });
    expect(result.warnings).toEqual(['Registered checker warning', result.staleWarning?.message]);

    resetInjectionsForTesting();
    registerHostPaths(host);
    const fallback = await handleH2aFocusCheck({ input, previousManifest }, workspace, versionStatus);
    expect(fallback).toMatchObject({ ok: true, documentType: 'report' });
    expect(checker).toHaveBeenCalledTimes(1);
  });

  it('propagates exceptions from the registered checker', async () => {
    const error = new Error('Registered checker failed');
    registerFocusArtifactChecker(() => { throw error; });
    await expect(handleH2aFocusCheck({ input }, workspace, versionStatus)).rejects.toBe(error);
  });

  it.each([false, true])('passes the resolved image directory with manifest supplied=%s', async (withManifest) => {
    const result = await handleH2aFocusCheck({ input, ...(withManifest ? { previousManifest } : {}) }, workspace, versionStatus);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(JSON.parse(result.documentDigest)).toEqual({
      imageBaseDir: docs,
      ...(withManifest ? { previousManifest: { revisionSeq: 1 } } : {}),
    });
  });

  it('returns host warnings alongside the stale renderer warning', async () => {
    const result = await handleH2aFocusCheck({ input }, workspace, versionStatus);
    expect(result.ok).toBe(true);
    expect(result.staleWarning?.code).toBe('focus-renderer-stale');
    expect(result.warnings).toEqual(['Host check warning', result.staleWarning?.message]);
  });
});

it.each(['stdout', 'stderr'] as const)('preserves split UTF-8 on worker %s', async (stream) => {
  const workerScript = join(scratch, `${stream}.mjs`);
  const message = stream === 'stdout'
    ? `${FOCUS_WORKER_RESULT_MARKER}${JSON.stringify({ ok: true, warnings: ['café'] })}\n`
    : 'café\n';
  writeFileSync(workerScript, `
    const bytes = Buffer.from(${JSON.stringify(message)});
    const split = bytes.indexOf(0xc3) + 1;
    process.${stream}.write(bytes.subarray(0, split), () => {
      setTimeout(() => process.${stream}.write(bytes.subarray(split)), 100);
    });
  `);
  const manager = new FocusBuildManager({ stateRoot: mkdtempSync(join(scratch, 'state-')), workerScript });
  try {
    const submitted = manager.submit({ workspaceRoot: scratch, input: 'dossier.json' });
    expect(submitted.ok).toBe(true);
    if (!submitted.ok) return;
    expect(await manager.getResult(submitted.jobId, 15_000)).toMatchObject(stream === 'stdout'
      ? { ok: true, warnings: ['café'] }
      : { ok: false, refusals: [{ code: 'worker_failed', message: expect.stringContaining('café') }] });
  } finally {
    await manager.close();
  }
}, 30_000);

describe('Focus worker preload with the REAL worker and registry (N1)', () => {
  const packageRoot = join(here, '..', '..');
  // The CI test lane runs from sources without a built dist, so compile
  // the real worker entry (and its graph) with the package's own
  // tsconfig into scratch — the same emit `make build-cluster-mesh`
  // ships, including the real inject-ports registry module.
  const distRoot = mkdtempSync(join(packageTmp, 'focus-worker-dist-'));
  const distWorker = join(distRoot, 'workstation/local/h2a/runtime/mcp/focus-worker.js');
  const distPorts = join(distRoot, 'workstation/local/h2a/inject-ports.js');
  afterAll(() => rmSync(distRoot, { recursive: true, force: true }));

  beforeAll(() => {
    const configPath = join(packageRoot, 'tsconfig.json');
    const config = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, packageRoot);
    const entry = join(packageRoot, 'src/workstation/local/h2a/runtime/mcp/focus-worker.ts');
    const program = ts.createProgram([entry], {
      ...parsed.options,
      outDir: distRoot,
      rootDir: join(packageRoot, 'src'),
      declaration: false,
      declarationMap: false,
      sourceMap: false,
      noEmit: false,
      noEmitOnError: false,
      incremental: false,
      composite: false,
    });
    program.emit();
    expect(existsSync(distWorker), 'tsc emit of the real focus-worker').toBe(true);
    expect(existsSync(distPorts), 'tsc emit of the real inject-ports').toBe(true);
  }, 120_000);

  afterEach(() => resetInjectionsForTesting());

  // A fixture h2a host root whose `dist/cm-injections.js` (the derived
  // default preload) registers Focus seams through the REAL registry
  // module the worker itself imports.
  function writeFixtureHost(): string {
    const hostRoot = mkdtempSync(join(scratch, 'host-'));
    mkdirSync(join(hostRoot, 'dist'), { recursive: true });
    writeFileSync(
      join(hostRoot, 'dist', 'cm-injections.js'),
      [
        `import { hostPathsFromPackageRoot, registerFocusArtifactWriter, registerFocusReleaseBundleBuilder, registerHostPaths } from ${JSON.stringify(pathToFileURL(distPorts).href)};`,
        "import { mkdirSync, writeFileSync } from 'node:fs';",
        "import { dirname } from 'node:path';",
        `registerHostPaths(hostPathsFromPackageRoot(${JSON.stringify(hostRoot)}));`,
        "registerFocusReleaseBundleBuilder((_, options) => { if (options.mode === 'report' && options.renderer === 'svelte') throw new Error('Host refused report renderer'); return { html: '<html>real-worker</html>', warnings: [], renderBundle: { build: { rendererSha256: 'fixture' } } }; });",
        'registerFocusArtifactWriter((path, content) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); });',
        '',
      ].join('\n'),
    );
    return hostRoot;
  }

  function writeWorkspace(): string {
    const workspace = mkdtempSync(join(workspaces, 'ws-'));
    writeFileSync(join(workspace, 'dossier.json'), JSON.stringify({ title: 'fixture' }));
    return workspace;
  }

  it.each([{}, { mode: 'report' }, { mode: 'report', renderer: 'svelte' }])('lets the thin host decide support for %j', async (options) => {
    // Exactly what h2a cm-injections-early.ts registers today; nothing else.
    registerHostPaths(hostPathsFromPackageRoot(writeFixtureHost()));
    const workspace = writeWorkspace();
    const output = join(workspace, 'out', 'dossier.html');
    mkdirSync(dirname(output), { recursive: true });
    const manager = new FocusBuildManager({
      stateRoot: mkdtempSync(join(scratch, 'state-')),
      workerScript: distWorker,
    });
    try {
      const submitted = await handleH2aFocusSubmitBuild({
        input: join(workspace, 'dossier.json'), output, ...options,
      }, workspace, manager);
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const result = await manager.getResult(submitted.jobId, 15_000);
      if ('renderer' in options) {
        expect(result).toMatchObject({
          ok: false, error: 'Host refused report renderer', refusals: [{ message: 'Host refused report renderer' }],
        });
      } else {
        expect(result.ok, JSON.stringify(result)).toBe(true);
        expect(readFileSync(output, 'utf8')).toBe('<html>real-worker</html>');
      }
    } finally {
      await manager.close();
    }
  }, 30_000);

  it('with no registration the real worker reports the missing seam', async () => {
    const workspace = writeWorkspace();
    const manager = new FocusBuildManager({
      stateRoot: mkdtempSync(join(scratch, 'state-')),
      workerScript: distWorker,
    });
    try {
      const submitted = manager.submit({ workspaceRoot: workspace, input: 'dossier.json', options: {} });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const result = await manager.getResult(submitted.jobId, 15_000);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/not registered/);
    } finally {
      await manager.close();
    }
  }, 30_000);

  it('the default worker entry without a preload fails the job loudly, before spawning', async () => {
    const workspace = writeWorkspace();
    const manager = new FocusBuildManager({ stateRoot: mkdtempSync(join(scratch, 'state-')) });
    try {
      const submitted = manager.submit({ workspaceRoot: workspace, input: 'dossier.json', options: {} });
      expect(submitted.ok).toBe(true);
      if (!submitted.ok) return;
      const result = await manager.getResult(submitted.jobId, 15_000);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toMatch(/worker preload is not registered/);
        expect(result.refusals.map((r) => r.code)).toContain('worker_preload_missing');
      }
    } finally {
      await manager.close();
    }
  }, 30_000);
});
