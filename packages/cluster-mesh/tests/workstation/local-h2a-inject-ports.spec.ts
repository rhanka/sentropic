/**
 * Registration API for the h2a injected edges (big-bang lots P8 + P8b).
 * Covers: missing -> InjectionNotRegisteredError, register -> get returns
 * the impl, re-register replaces, assertInjected/listMissing lifecycle,
 * and the P8b host-paths seam (strict + fail-soft accessors).
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CURRENT_SHIPPED_ENTRY_DIGESTS,
  INJECTION_MANIFEST,
  INJECTION_SEAMS,
  InjectionNotRegisteredError,
  PRIOR_SHIPPED_ENTRY_DIGESTS,
  TRACK_READ_TOOL_DESCRIPTORS,
  V2_KEYS,
  assertInjected,
  buildFocusReleaseBundle,
  callTrackReadTool,
  captureHostOperatorNotices,
  foldWebjobs,
  getCaptureQualificationPath,
  getConductorTrustLoader,
  getDesignSystemElementsVendorDir,
  getFocusAppDir,
  getFocusKitDir,
  getHostPaths,
  getPackedAssetsRoot,
  getRegistryEntriesPath,
  getUiRenderInlineDir,
  getH2aEntrypointPath,
  hostPathsFromPackageRoot,
  getFocusArtifactChecker,
  getFocusArtifactWriter,
  getFocusDossierValidator,
  getFocusReleaseBundleBuilder,
  getFocusThemeValidator,
  getH2aRuntimeLoader,
  getHostOperatorNoticesReader,
  getLaneScopeAdapterLoader,
  getMcpDelegationAttestationsReader,
  getMcpServe,
  getProviderEvidenceLoader,
  getCurrentShippedEntryDigests,
  getPriorShippedEntryDigests,
  getShippedEntryDigests,
  getHumanOutputLoader,
  getTrackEngine,
  getTrackMcp,
  getTrackReadToolDescriptors,
  getTrackRegistryManifest,
  getWebjobs,
  getWebjobsAuth,
  getWebjobsProc,
  isInjectionRegistered,
  isProcessAlive,
  listMissingInjections,
  listRegisteredInjections,
  loadConductorTrust,
  loadH2aRuntime,
  loadHumanOutput,
  loadLaneScopeAdapter,
  loadProviderEvidence,
  readMcpDelegationAttestations,
  registerConductorTrustLoader,
  registerHostPaths,
  registerHumanOutputLoader,
  registerPeerPackageResolver,
  registerProviderEvidence,
  resolvePeerPackage,
  tryGetH2aEntrypointPath,
  tryGetH2aPackageRoot,
  tryGetHostPaths,
  tryGetProviderEvidenceSync,
  tryGetWorkerPreload,
  tryResolvePeerPackage,
  registerFocusArtifactChecker,
  registerFocusArtifactWriter,
  registerFocusDossierValidator,
  registerFocusReleaseBundleBuilder,
  registerFocusThemeValidator,
  registerH2aRuntimeLoader,
  registerHostOperatorNoticesReader,
  registerLaneScopeAdapterLoader,
  registerMcpDelegationAttestationsReader,
  registerMcpServe,
  registerProviderEvidenceLoader,
  registerShippedEntryDigests,
  registerTrackEngine,
  registerTrackMcp,
  registerTrackRegistryManifest,
  registerWebjobs,
  registerWebjobsAuth,
  registerWebjobsProc,
  resetInjectionsForTesting,
  runMcpServe,
  trackRegistryPackageManifest,
  writeFocusArtifactFile,
  type FocusReleaseBundleOutcomeLike,
} from '../../src/workstation/local/h2a/inject-ports.js';
import * as entry from '../../src/workstation/local/h2a/index.js';

beforeEach(() => resetInjectionsForTesting());
afterEach(() => resetInjectionsForTesting());

const requiredSeams = INJECTION_SEAMS.filter((seam) => seam !== 'registerFocusArtifactChecker');

function registerAll(): void {
  registerMcpServe(() => 0);
  registerHostOperatorNoticesReader(() => ['notice']);
  registerMcpDelegationAttestationsReader(() => ({ values: [], known: true }));
  registerFocusReleaseBundleBuilder(
    () => ({ renderBundle: { build: { rendererSha256: 'x' } }, warnings: [] }) as FocusReleaseBundleOutcomeLike,
  );
  registerFocusArtifactWriter(() => undefined);
  registerTrackRegistryManifest({ format: 'sentropic.registry-package/v1', entries: [{ id: 'sentropic.track' }] });
  registerTrackMcp({
    descriptors: [{ name: 'track_query', description: 'query', inputSchema: { type: 'object' } }],
    callTool: (_source, name) => ({ text: `called:${name}` }),
  });
  registerTrackEngine({
    EventStore: class { constructor(readonly eventsPath: string) {} } as never,
    Track: class { constructor(readonly store: unknown) {} } as never,
  });
  registerFocusThemeValidator({ validateThemeCss: (css) => css, validateThemeId: (id) => id });
  registerFocusDossierValidator({ validateDecisionDossierDocument: () => ({ ok: true }) });
  registerH2aRuntimeLoader(async () => ({ queryLanes: () => ['lane'] }));
  registerProviderEvidenceLoader(async () => ({ directProvider: () => undefined }));
  registerLaneScopeAdapterLoader(async () => ({
    launchLaneInScope: async () => ({ ok: false as const, reason: 'test' }),
  }));
  registerConductorTrustLoader(async () => ({ conductorFolderTrustSync: () => true }) as never);
  registerHumanOutputLoader(async () => ({ getHumanOutputCatalog: () => ({ locale: 'en', strings: {} }) }));
  registerPeerPackageResolver((specifier) => join('fixture-peers', specifier, 'index.js'));
  registerWebjobs({
    V2_KEYS: { enqueue: ['slot'] },
    foldWebjobs: () => ({ records: [] }),
    projectWebLanes: () => ({ lanes: [] }),
    commitWebjob: () => ({ code: 0, jobId: 'extjob:1' }),
    jobIdFor: (key) => `extjob:${key}`,
    scopedKeyFor: (uuid, key) => `${uuid}:${key}`,
  });
  registerWebjobsAuth({
    deriveWebjobSigner: () => ({ agentUuid: 'u', keyId: 'k', privateKeyPem: 'pem' }),
    enrolledKeyIds: () => new Map([['u', 'i']]),
    signWebjobRequest: () => ({ payload: {}, signatureBase64: 'sig' }),
    verifyWebjobRequest: () => true,
    webjobGrantAdmits: () => true,
  });
  registerWebjobsProc({
    isProcessAlive: () => true,
    sweepExpiredWebjobs: () => ({ code: 0, stale: 0 }),
    readProcessIdentity: () => undefined,
  });
  registerHostPaths(hostPathsFromPackageRoot(join('fixture-host', 'h2a')));
  registerShippedEntryDigests({
    current: new Map([
      ['sentropic.h2a', { id: 'sentropic.h2a', packageName: '@sentropic/h2a', packageVersion: '1.2.3', digest: 'c'.repeat(64) }],
    ]),
    prior: new Map([
      ['d'.repeat(64), { id: 'sentropic.h2a', packageName: '@sentropic/h2a', packageVersion: '1.2.2' }],
    ]),
  });
}

describe('workstation/local/h2a injection seams (P8 + P8b)', () => {
  it('lists all 22 seams once, exported from the subpath entry', () => {
    expect(INJECTION_SEAMS).toHaveLength(22);
    expect(new Set(INJECTION_SEAMS).size).toBe(22);
    expect(INJECTION_MANIFEST.map((e) => e.seam)).toEqual([...INJECTION_SEAMS]);
    expect(INJECTION_MANIFEST.find((e) => e.seam === 'registerFocusArtifactChecker')?.defaultBehavior).toBe('falls back');
    for (const seam of INJECTION_SEAMS) {
      expect(typeof (entry as Record<string, unknown>)[seam]).toBe('function');
    }
    expect(typeof entry.assertInjected).toBe('function');
    expect(typeof entry.listMissingInjections).toBe('function');
  });

  it('throws a typed error when a seam is used before registration', async () => {
    const io = { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr };
    for (const use of [
      () => getMcpServe(),
      () => runMcpServe({}, io),
      () => getHostOperatorNoticesReader(),
      () => getMcpDelegationAttestationsReader(),
      () => buildFocusReleaseBundle({}),
      () => writeFocusArtifactFile('out', 'x'),
      () => getFocusReleaseBundleBuilder(),
      () => getFocusArtifactWriter(),
      () => getTrackRegistryManifest(),
      () => getTrackMcp(),
      () => callTrackReadTool('root', 'track_query', {}),
      () => getTrackEngine(),
      () => getFocusThemeValidator(),
      () => getFocusDossierValidator(),
      () => getH2aRuntimeLoader(),
      () => getProviderEvidenceLoader(),
      () => getLaneScopeAdapterLoader(),
      () => getConductorTrustLoader(),
      () => getHumanOutputLoader(),
      () => resolvePeerPackage('@sentropic/track/package.json'),
      () => getWebjobs(),
      () => getWebjobsAuth(),
      () => getWebjobsProc(),
      () => foldWebjobs('root'),
      () => isProcessAlive({}),
      () => getHostPaths(),
      () => getH2aEntrypointPath(),
      () => getFocusKitDir(),
      () => getCaptureQualificationPath(),
      () => getRegistryEntriesPath(),
      () => getPackedAssetsRoot(),
      () => getDesignSystemElementsVendorDir(),
      () => getUiRenderInlineDir(),
      () => getFocusAppDir(),
      () => getShippedEntryDigests(),
      () => getCurrentShippedEntryDigests(),
      () => getPriorShippedEntryDigests(),
      () => CURRENT_SHIPPED_ENTRY_DIGESTS.get('sentropic.h2a'),
      () => PRIOR_SHIPPED_ENTRY_DIGESTS.get('d'.repeat(64)),
      () => [...PRIOR_SHIPPED_ENTRY_DIGESTS],
    ]) {
      expect(use).toThrow(InjectionNotRegisteredError);
      expect(use).toThrow(/is not registered \(PORT-EDGE: inject \(P8\)\)/);
    }
    await expect(loadH2aRuntime()).rejects.toThrow(InjectionNotRegisteredError);
    await expect(loadProviderEvidence()).rejects.toThrow(InjectionNotRegisteredError);
    await expect(loadHumanOutput()).rejects.toThrow(InjectionNotRegisteredError);
    expect(tryGetProviderEvidenceSync()).toBeUndefined();
    expect(tryResolvePeerPackage('@sentropic/track/package.json')).toBeUndefined();
    expect(tryGetWorkerPreload()).toBeUndefined();
    await expect(loadLaneScopeAdapter()).rejects.toThrow(InjectionNotRegisteredError);
    await expect(loadConductorTrust()).rejects.toThrow(InjectionNotRegisteredError);
  });

  it('keeps collection seams empty (not throwing) before registration', () => {
    expect(captureHostOperatorNotices()).toEqual([]);
    expect(readMcpDelegationAttestations('root', [])).toEqual({ values: [], known: false });
    expect(trackRegistryPackageManifest.entries).toEqual([]);
    expect([...TRACK_READ_TOOL_DESCRIPTORS]).toEqual([]);
    expect(getTrackReadToolDescriptors()).toEqual([]);
    expect(Object.keys(V2_KEYS)).toEqual([]);
  });

  it('register then get returns the impl, and forwarders use it', async () => {
    const serve = () => 7;
    registerMcpServe(serve);
    expect(getMcpServe()).toBe(serve);
    expect(runMcpServe({}, { stdin: process.stdin, stdout: process.stdout, stderr: process.stderr })).toBe(7);
    expect(isInjectionRegistered('registerMcpServe')).toBe(true);

    registerTrackMcp({
      descriptors: [{ name: 'track_get', description: 'get', inputSchema: {} }],
      callTool: (_s, name) => ({ text: name, hint: 'h' }),
    });
    expect(getTrackMcp().descriptors).toHaveLength(1);
    expect(TRACK_READ_TOOL_DESCRIPTORS.map((d) => d.name)).toEqual(['track_get']);
    expect(callTrackReadTool({ cwd: '.' }, 'track_get', {})).toEqual({ text: 'track_get', hint: 'h' });

    const runtime = { queryLanes: () => ['a'] };
    registerH2aRuntimeLoader(async () => runtime);
    expect(await loadH2aRuntime()).toBe(runtime);
    expect(getH2aRuntimeLoader()).toBeDefined();
  });

  it('re-register replaces the previous impl', () => {
    registerHostOperatorNoticesReader(() => ['first']);
    expect(captureHostOperatorNotices()).toEqual(['first']);
    registerHostOperatorNoticesReader(() => ['second']);
    expect(captureHostOperatorNotices()).toEqual(['second']);
    expect(getHostOperatorNoticesReader()()).toEqual(['second']);
  });

  it('assertInjected fails fast until every required seam is registered', () => {
    expect(listMissingInjections()).toEqual(requiredSeams);
    expect(listRegisteredInjections()).toEqual([]);
    expect(() => assertInjected()).toThrow(/registerMcpServe/);

    registerAll();
    expect(listMissingInjections()).toEqual([]);
    expect(listRegisteredInjections()).toEqual(requiredSeams);
    expect(() => assertInjected()).not.toThrow();
    expect(trackRegistryPackageManifest.entries).toHaveLength(1);
    expect(Object.keys(V2_KEYS)).toEqual(['enqueue']);
    expect(isProcessAlive({})).toBe(true);
  });

  it('host paths: fail-soft probes stay undefined until registered (P8b)', () => {
    expect(tryGetHostPaths()).toBeUndefined();
    expect(tryGetH2aEntrypointPath()).toBeUndefined();
    expect(tryGetH2aPackageRoot()).toBeUndefined();

    const root = join('fixture-host', 'h2a');
    const derived = hostPathsFromPackageRoot(root);
    expect(derived.entrypoint).toBe(join(root, 'dist', 'bin.js'));
    // N1 (P13): the worker preload defaults to the host composition root.
    expect(derived.workerPreload).toBe(join(root, 'dist', 'cm-injections.js'));
    expect(derived.focusKitDir).toBe(join(root, 'focus-kit'));
    expect(derived.captureQualificationPath).toBe(join(root, 'fixtures', 'capture-qualification.json'));
    expect(derived.registryEntriesPath).toBe(join(root, 'registry', 'entries.v1.json'));
    expect(derived.designSystemElementsVendorDir).toBe(join(root, 'vendor', 'design-system-elements'));
    expect(derived.uiRenderInlineDir).toBe(join(root, 'vendor', 'ui-render-inline'));
    expect(derived.focusAppDir).toBe(join(root, 'focus-app'));

    registerHostPaths({ ...derived, entrypoint: join('fixture-image', 'bin.js') });
    expect(tryGetWorkerPreload()).toBe(join(root, 'dist', 'cm-injections.js'));
    expect(getH2aEntrypointPath()).toBe(join('fixture-image', 'bin.js'));
    expect(tryGetH2aEntrypointPath()).toBe(join('fixture-image', 'bin.js'));
    expect(tryGetH2aPackageRoot()).toBe(root);
    expect(getFocusKitDir()).toBe(join(root, 'focus-kit'));
    expect(getPackedAssetsRoot()).toBe(root);
    expect(getHostPaths().registryEntriesPath).toBe(join(root, 'registry', 'entries.v1.json'));
    expect(isInjectionRegistered('registerHostPaths')).toBe(true);
  });

  it('assertInjected refuses host paths without a worker preload (N1)', () => {
    registerAll();
    expect(() => assertInjected()).not.toThrow();
    const withoutPreload: Record<string, string | undefined> = {
      ...hostPathsFromPackageRoot(join('fixture-host', 'h2a')),
    };
    delete withoutPreload.workerPreload;
    registerHostPaths(withoutPreload as never);
    expect(() => assertInjected()).toThrow(InjectionNotRegisteredError);
    expect(() => assertInjected()).toThrow(/hostPaths\.workerPreload/);
  });

  it('registers provider evidence synchronously for same-tick reads (D5)', async () => {
    const evidence = { directProvider: () => ({ host: 'muse' }) };
    registerProviderEvidence(evidence);
    expect(tryGetProviderEvidenceSync()).toBe(evidence);
    expect(isInjectionRegistered('registerProviderEvidenceLoader')).toBe(true);
    expect(await loadProviderEvidence()).toBe(evidence);
  });

  it('resolves peer packages through the registered host resolver (F2)', () => {
    registerPeerPackageResolver((specifier) => {
      if (specifier === '@sentropic/track/package.json') return join('peers', 'track', 'package.json');
      throw new Error(`Cannot find module '${specifier}'`);
    });
    expect(resolvePeerPackage('@sentropic/track/package.json')).toBe(join('peers', 'track', 'package.json'));
    expect(tryResolvePeerPackage('@sentropic/track/package.json')).toBe(join('peers', 'track', 'package.json'));
    expect(tryResolvePeerPackage('@sentropic/h2a-runtime')).toBeUndefined();
    expect(() => resolvePeerPackage('@sentropic/h2a-runtime')).toThrow(/Cannot find module/);
  });

  it('assertInjected carries every missing seam on the error (NIT-7)', () => {
    let caught: unknown;
    try {
      assertInjected();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InjectionNotRegisteredError);
    expect((caught as InjectionNotRegisteredError).missing).toEqual(requiredSeams);
    expect((caught as InjectionNotRegisteredError).injection).toBe(INJECTION_SEAMS[0]);
  });

  it('shipped-entry digests: live views follow registration, never empty (D3)', () => {
    expect(isInjectionRegistered('registerShippedEntryDigests')).toBe(false);
    expect(() => CURRENT_SHIPPED_ENTRY_DIGESTS.size).toThrow(InjectionNotRegisteredError);

    const current = new Map([
      ['sentropic.h2a', { id: 'sentropic.h2a', packageName: '@sentropic/h2a', packageVersion: '1.2.3', digest: 'c'.repeat(64) }],
      ['sentropic.track', { id: 'sentropic.track', packageName: '@sentropic/track', packageVersion: '1.2.3', digest: 'e'.repeat(64) }],
    ]);
    const prior = new Map([
      ['d'.repeat(64), { id: 'sentropic.h2a', packageName: '@sentropic/h2a', packageVersion: '1.2.2' }],
    ]);
    registerShippedEntryDigests({ current, prior });
    expect(getShippedEntryDigests()).toEqual({ current, prior });
    expect(getCurrentShippedEntryDigests()).toBe(current);
    expect(getPriorShippedEntryDigests()).toBe(prior);
    expect(CURRENT_SHIPPED_ENTRY_DIGESTS.get('sentropic.h2a')?.digest).toBe('c'.repeat(64));
    expect(CURRENT_SHIPPED_ENTRY_DIGESTS.has('sentropic.track')).toBe(true);
    expect(CURRENT_SHIPPED_ENTRY_DIGESTS.size).toBe(2);
    expect([...PRIOR_SHIPPED_ENTRY_DIGESTS].map(([, desc]) => desc.packageVersion)).toEqual(['1.2.2']);

    registerShippedEntryDigests({ current: new Map(), prior: new Map() });
    expect(CURRENT_SHIPPED_ENTRY_DIGESTS.get('sentropic.h2a')).toBeUndefined();
    resetInjectionsForTesting();
    expect(() => PRIOR_SHIPPED_ENTRY_DIGESTS.get('d'.repeat(64))).toThrow(InjectionNotRegisteredError);
  });

  it('reset restores the unregistered state', () => {
    registerAll();
    const checker = () => ({ ok: false as const, issues: [] });
    registerFocusArtifactChecker(checker);
    expect(getFocusArtifactChecker()).toBe(checker);
    expect(listRegisteredInjections()).toEqual([...INJECTION_SEAMS]);
    resetInjectionsForTesting();
    expect(listMissingInjections()).toEqual(requiredSeams);
    expect(getFocusArtifactChecker()).toBeUndefined();
    expect(() => getTrackEngine()).toThrow(InjectionNotRegisteredError);
    expect(captureHostOperatorNotices()).toEqual([]);
    expect(tryGetHostPaths()).toBeUndefined();
    expect(() => getH2aEntrypointPath()).toThrow(InjectionNotRegisteredError);
  });
});

describe('workstation/local/h2a MCP tools import tolerance (P10)', () => {
  const TOOLS = '../../src/workstation/local/h2a/runtime/mcp/tools.js';
  const PORTS = '../../src/workstation/local/h2a/inject-ports.js';
  type ToolsModule = { H2A_CLI_MCP_TOOL_DESCRIPTORS: readonly { name: string }[] };
  type PortsModule = { registerTrackMcp: (port: unknown) => void };

  it('imports without Track registration, serving only non-Track descriptors', async () => {
    vi.resetModules();
    const tools = (await import(TOOLS)) as ToolsModule;
    const names = tools.H2A_CLI_MCP_TOOL_DESCRIPTORS.map((tool) => tool.name);
    expect(names.length).toBeGreaterThan(0);
    expect(names).not.toContain('track_report');
  });

  it('keeps the eager descriptor invariant once Track is registered', async () => {
    vi.resetModules();
    const ports = (await import(PORTS)) as PortsModule;
    ports.registerTrackMcp({ descriptors: [], callTool: () => ({ text: '' }) });
    await expect(import(TOOLS)).rejects.toThrow('h2a MCP tool descriptor missing for track_report');
  });
});
