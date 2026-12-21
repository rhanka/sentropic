/**
 * Registration API for the h2a injected edges (big-bang lot P8).
 * Covers: missing -> InjectionNotRegisteredError, register -> get returns
 * the impl, re-register replaces, assertInjected/listMissing lifecycle.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
  getConductorTrustLoader,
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
}

describe('workstation/local/h2a injection seams (P8)', () => {
  it('lists all 17 seams once, exported from the subpath entry', () => {
    expect(INJECTION_SEAMS).toHaveLength(17);
    expect(new Set(INJECTION_SEAMS).size).toBe(17);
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

  it('reset restores the unregistered state', () => {
    registerAll();
    resetInjectionsForTesting();
    expect(listMissingInjections()).toEqual([...INJECTION_SEAMS]);
    expect(() => getTrackEngine()).toThrow(InjectionNotRegisteredError);
    expect(captureHostOperatorNotices()).toEqual([]);
  });
});
