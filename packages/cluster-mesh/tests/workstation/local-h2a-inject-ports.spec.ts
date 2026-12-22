/**
 * Registration API for the h2a injected edges (big-bang lots P8 + P8b).
 * Covers: missing -> InjectionNotRegisteredError, register -> get returns
 * the impl, re-register replaces, assertInjected/listMissing lifecycle,
 * and the P8b host-paths seam (strict + fail-soft accessors).
 */
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  INJECTION_MANIFEST,
  INJECTION_SEAMS,
  InjectionNotRegisteredError,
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
  loadLaneScopeAdapter,
  loadProviderEvidence,
  readMcpDelegationAttestations,
  registerConductorTrustLoader,
  registerHostPaths,
  tryGetH2aEntrypointPath,
  tryGetH2aPackageRoot,
  tryGetHostPaths,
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
}

describe('workstation/local/h2a injection seams (P8 + P8b)', () => {
  it('lists all 18 seams once, exported from the subpath entry', () => {
    expect(INJECTION_SEAMS).toHaveLength(18);
    expect(new Set(INJECTION_SEAMS).size).toBe(18);
    expect(INJECTION_MANIFEST.map((e) => e.seam)).toEqual([...INJECTION_SEAMS]);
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
    ]) {
      expect(use).toThrow(InjectionNotRegisteredError);
      expect(use).toThrow(/is not registered \(PORT-EDGE: inject \(P8\)\)/);
    }
    await expect(loadH2aRuntime()).rejects.toThrow(InjectionNotRegisteredError);
    await expect(loadProviderEvidence()).rejects.toThrow(InjectionNotRegisteredError);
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

  it('assertInjected fails fast until every seam is registered', () => {
    expect(listMissingInjections()).toEqual([...INJECTION_SEAMS]);
    expect(listRegisteredInjections()).toEqual([]);
    expect(() => assertInjected()).toThrow(/registerMcpServe/);

    registerAll();
    expect(listMissingInjections()).toEqual([]);
    expect(listRegisteredInjections()).toEqual([...INJECTION_SEAMS]);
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
    expect(derived.focusKitDir).toBe(join(root, 'focus-kit'));
    expect(derived.captureQualificationPath).toBe(join(root, 'fixtures', 'capture-qualification.json'));
    expect(derived.registryEntriesPath).toBe(join(root, 'registry', 'entries.v1.json'));
    expect(derived.designSystemElementsVendorDir).toBe(join(root, 'vendor', 'design-system-elements'));
    expect(derived.uiRenderInlineDir).toBe(join(root, 'vendor', 'ui-render-inline'));
    expect(derived.focusAppDir).toBe(join(root, 'focus-app'));

    registerHostPaths({ ...derived, entrypoint: join('fixture-image', 'bin.js') });
    expect(getH2aEntrypointPath()).toBe(join('fixture-image', 'bin.js'));
    expect(tryGetH2aEntrypointPath()).toBe(join('fixture-image', 'bin.js'));
    expect(tryGetH2aPackageRoot()).toBe(root);
    expect(getFocusKitDir()).toBe(join(root, 'focus-kit'));
    expect(getPackedAssetsRoot()).toBe(root);
    expect(getHostPaths().registryEntriesPath).toBe(join(root, 'registry', 'entries.v1.json'));
    expect(isInjectionRegistered('registerHostPaths')).toBe(true);
  });

  it('assertInjected carries every missing seam on the error (NIT-7)', () => {
    let caught: unknown;
    try {
      assertInjected();
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(InjectionNotRegisteredError);
    expect((caught as InjectionNotRegisteredError).missing).toEqual([...INJECTION_SEAMS]);
    expect((caught as InjectionNotRegisteredError).injection).toBe(INJECTION_SEAMS[0]);
  });

  it('reset restores the unregistered state', () => {
    registerAll();
    resetInjectionsForTesting();
    expect(listMissingInjections()).toEqual([...INJECTION_SEAMS]);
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
