import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
  CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
  CLUSTER_MESH_NAMESPACES,
  CLUSTER_MESH_NAMESPACES_V0_3_0,
  CODE_GIT_CAPABILITIES,
  CODE_GIT_CONTRACT_VERSION,
  CODE_GIT_CORE_CAPABILITIES,
  CODE_GIT_N_N1_FIXTURE_DIGEST,
  CODE_GIT_N_N1_NEGOTIATION_FIXTURES,
  CODE_GIT_NAMESPACE,
  CODE_GIT_NAMESPACE_CONTRACT_MANIFEST,
  CODE_GIT_READ_SIDE_CAPABILITIES,
  FEEDBACKS_NAMESPACE,
  isClusterMeshNamespace,
  isCodeGitCapability,
  isLegacyClusterMeshNamespaceV030,
  MEMORY_NAMESPACE,
  negotiateNamespaceCapabilities,
  PAGES_NAMESPACE,
  serializeCodeGitNegotiationFixtures,
  type ClusterMeshNamespaceModule,
  type VerifiedInvocationContextPort,
} from '../../contracts/src/index.js';
import type { InvocationReceiptPort } from '../../events/src/index.js';
import { disabledNamespaceModule } from '../src/compose/disabled.js';

// The five namespaces a composition may intentionally prepare as unmounted.
const DISABLEABLE_NAMESPACES = ['/llm-mesh', '/gw', '/memory', '/apps', '/pages'] as const;

// API registrations are mounted namespaces. Read as source text: importing `api/src/app.ts`
// would pull the product service graph into a package test.
const MOUNTED_NAMESPACE_PATTERN = /namespace: '(\/[a-z-]+)'/gu;

const mountedNamespaces = (): string[] => {
  const source = readFileSync(new URL('../../../api/src/app.ts', import.meta.url), 'utf8');
  return [...source.matchAll(MOUNTED_NAMESPACE_PATTERN)].map((match) => match[1]!);
};

const contractsPackageVersion = (
  JSON.parse(
    readFileSync(new URL('../../contracts/package.json', import.meta.url), 'utf8'),
  ) as { readonly version: string }
).version;

describe('cluster mesh namespace module contract', () => {
  it('existing namespaces and memory restrictions remain unchanged', () => {
    expect(Object.isFrozen(CLUSTER_MESH_NAMESPACES_V0_3_0)).toBe(true);
    expect(Object.isFrozen(CLUSTER_MESH_NAMESPACES)).toBe(true);
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).toHaveLength(29);
    expect(new Set(CLUSTER_MESH_NAMESPACES_V0_3_0).size).toBe(29);
    expect(CLUSTER_MESH_NAMESPACES.slice(0, 29)).toEqual(CLUSTER_MESH_NAMESPACES_V0_3_0);
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).not.toContain('/code-git');
    expect(isLegacyClusterMeshNamespaceV030('/session')).toBe(true);
    expect(isLegacyClusterMeshNamespaceV030('/memory')).toBe(true);
    expect(isLegacyClusterMeshNamespaceV030('/code-git')).toBe(false);
    expect(MEMORY_NAMESPACE).toBe('/memory');
    expect(CLUSTER_MESH_NAMESPACES).toContain('/memory');

    // Existing namespaces remain valid for N-1 and N clients, while unknown versions are rejected.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/session',
        clientVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
        supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
      }),
    ).toMatchObject({
      ok: true,
      status: 'compatible',
      namespace: '/session',
      contractVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
    });

    expect(
      negotiateNamespaceCapabilities({
        namespace: '/session',
        clientVersion: 'cluster-mesh.namespace/9.9.9',
        supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'incompatible_contract_version',
      namespace: '/session',
    });

    // /memory refuses /code-git reuse via required or advertised capabilities.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/memory',
        requiredCapabilities: ['code-git.history'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'memory_namespace_isolation',
      namespace: '/memory',
      unsupportedCapabilities: ['code-git.history'],
    });

    expect(
      negotiateNamespaceCapabilities({
        namespace: '/memory',
        advertisedCapabilities: ['/code-git', 'code-git.diff'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'memory_namespace_isolation',
      namespace: '/memory',
      unsupportedCapabilities: ['/code-git', 'code-git.diff'],
    });

    // Other existing namespaces cannot hijack /code-git capabilities either.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/session',
        requiredCapabilities: ['code-git.history'],
        advertisedCapabilities: ['code-git.history'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/session',
      unsupportedCapabilities: ['code-git.history'],
    });

    for (const invalid of ['/unknown-namespace', '', '__proto__', 'constructor', 'toString', null, undefined, 42]) {
      expect(isClusterMeshNamespace(invalid)).toBe(false);
    }

    expect(
      negotiateNamespaceCapabilities({
        namespace: '/unknown-namespace',
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unknown_namespace',
      namespace: '/unknown-namespace',
    });
  });

  it('code Git is in the closed namespace contract and N-1 clients explicitly reject unsupported capabilities', () => {
    expect(CODE_GIT_NAMESPACE).toBe('/code-git');
    expect(CLUSTER_MESH_NAMESPACES).toHaveLength(32);
    expect(new Set(CLUSTER_MESH_NAMESPACES).size).toBe(32);
    expect(CLUSTER_MESH_NAMESPACES).toContain('/code-git');
    expect(isClusterMeshNamespace('/code-git')).toBe(true);
    expect(CODE_GIT_NAMESPACE).not.toBe(MEMORY_NAMESPACE);

    expect(Object.isFrozen(CODE_GIT_CORE_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(CODE_GIT_READ_SIDE_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(CODE_GIT_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(CODE_GIT_N_N1_NEGOTIATION_FIXTURES)).toBe(true);
    expect(Object.isFrozen(CODE_GIT_NAMESPACE_CONTRACT_MANIFEST)).toBe(true);

    expect(CODE_GIT_CAPABILITIES).toEqual([
      'code-git.registry',
      'code-git.history',
      'code-git.pr',
      'code-git.diff',
      'code-git.code',
      'code-git.coverage',
      'code-git.cross-repository',
      'code-git.line-attribution',
      'code-git.symbol-history',
      'code-git.reasons',
    ]);
    for (const cap of CODE_GIT_CAPABILITIES) {
      expect(isCodeGitCapability(cap)).toBe(true);
    }
    expect(isCodeGitCapability('memory.read')).toBe(false);
    expect(isCodeGitCapability('code-git.unknown')).toBe(false);
    expect(isCodeGitCapability('__proto__')).toBe(false);

    // N client negotiates /code-git and all advertised capabilities cleanly.
    const nClient = negotiateNamespaceCapabilities({
      namespace: '/code-git',
      clientVersion: CODE_GIT_CONTRACT_VERSION,
      supportedNamespaces: CLUSTER_MESH_NAMESPACES,
      requiredCapabilities: [...CODE_GIT_CAPABILITIES],
      advertisedCapabilities: [...CODE_GIT_CAPABILITIES],
    });
    expect(nClient).toEqual({
      ok: true,
      status: 'compatible',
      namespace: '/code-git',
      contractVersion: CODE_GIT_CONTRACT_VERSION,
      negotiatedCapabilities: [...CODE_GIT_CAPABILITIES],
    });

    // N client using the 0.3.1 namespace contract version negotiates /code-git core capabilities cleanly.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
        supportedNamespaces: CLUSTER_MESH_NAMESPACES,
        requiredCapabilities: [...CODE_GIT_CORE_CAPABILITIES],
        advertisedCapabilities: [...CODE_GIT_CORE_CAPABILITIES],
      }),
    ).toEqual({
      ok: true,
      status: 'compatible',
      namespace: '/code-git',
      contractVersion: CODE_GIT_CONTRACT_VERSION,
      negotiatedCapabilities: [...CODE_GIT_CORE_CAPABILITIES],
    });

    // N-1 client (0.3.0 closed 29-namespace list) explicitly rejects /code-git.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
        requiredCapabilities: ['code-git.registry'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_namespace',
      namespace: '/code-git',
    });

    // N-1 client with mismatched contract version explicitly rejects /code-git.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
        requiredCapabilities: ['code-git.history'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'incompatible_contract_version',
      namespace: '/code-git',
    });

    // N+1 or unknown /code-git contract version is explicitly rejected.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: 'code-git.contract/2',
        requiredCapabilities: ['code-git.history'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'incompatible_contract_version',
      namespace: '/code-git',
    });

    // N-1 peer lacking requested /code-git capabilities explicitly lists unsupported capabilities.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: ['code-git.registry', 'code-git.diff', 'code-git.reasons'],
        advertisedCapabilities: ['code-git.registry'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: ['code-git.diff', 'code-git.reasons'],
    });

    // Closed capability contract rejects unknown capabilities even when advertised by both peers.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: ['code-git.unknown'],
        advertisedCapabilities: ['code-git.unknown'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: ['code-git.unknown'],
    });

    // Unknown advertised tokens are rejected even when nothing is required.
    for (const token of ['bogus.cap', '/session']) {
      expect(
        negotiateNamespaceCapabilities({
          namespace: '/code-git',
          advertisedCapabilities: [token],
        }),
      ).toMatchObject({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: '/code-git',
        unsupportedCapabilities: [token],
      });
    }

    // A known advertised token mixed with an unknown one still rejects explicitly.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        requiredCapabilities: ['code-git.registry'],
        advertisedCapabilities: ['code-git.registry', 'bogus.cap'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: ['bogus.cap'],
    });

    // Invalid advertised tokens are rejected, never silently dropped.
    for (const token of ['', '__proto__', 'constructor', 'prototype', 42, null]) {
      expect(
        negotiateNamespaceCapabilities({
          namespace: '/code-git',
          advertisedCapabilities: [token as unknown as string],
        }),
      ).toMatchObject({
        ok: false,
        status: 'incompatible',
        reason: 'unsupported_capability',
        namespace: '/code-git',
        unsupportedCapabilities: [String(token)],
      });
    }

    // No advertisement means no delivered capabilities: absence is explicit, never silently full.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        requiredCapabilities: ['code-git.reasons'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: ['code-git.reasons'],
    });

    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        requiredCapabilities: [...CODE_GIT_CORE_CAPABILITIES],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: [...CODE_GIT_CORE_CAPABILITIES],
    });

    // Memory capabilities cannot be piggybacked on /code-git either.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/code-git',
        clientVersion: CODE_GIT_CONTRACT_VERSION,
        requiredCapabilities: ['memory.read'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'memory_namespace_isolation',
      namespace: '/code-git',
      unsupportedCapabilities: ['memory.read'],
    });

    // Every exported N/N-1 negotiation fixture reproduces its declared outcome deterministically.
    expect(CODE_GIT_N_N1_NEGOTIATION_FIXTURES.length).toBeGreaterThanOrEqual(12);
    const seenFixtureIds = new Set<string>();
    for (const fixture of CODE_GIT_N_N1_NEGOTIATION_FIXTURES) {
      expect(seenFixtureIds.has(fixture.id), `duplicate fixture id: ${fixture.id}`).toBe(false);
      seenFixtureIds.add(fixture.id);
      const actual = negotiateNamespaceCapabilities(fixture.request);
      expect(actual, fixture.id).toMatchObject(fixture.expected);
    }

    // Public fixture canonical digest matches the pinned R-C contract manifest digest.
    const canonicalFixtures = serializeCodeGitNegotiationFixtures();
    const digest = createHash('sha256').update(canonicalFixtures, 'utf8').digest('hex');
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(CODE_GIT_N_N1_FIXTURE_DIGEST).toBe(digest);
    expect(CODE_GIT_NAMESPACE_CONTRACT_MANIFEST).toMatchObject({
      packageName: '@sentropic/contracts',
      packageVersion: contractsPackageVersion,
      namespace: '/code-git',
      namespaceContractVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
      legacyNamespaceContractVersion: CLUSTER_MESH_NAMESPACE_LEGACY_CONTRACT_VERSION,
      codeGitContractVersion: CODE_GIT_CONTRACT_VERSION,
      namespaceCount: 32,
      legacyNamespaceCount: 29,
      fixtureCount: CODE_GIT_N_N1_NEGOTIATION_FIXTURES.length,
      fixtureDigest: digest,
    });
  });

  it('should append /pages after /code-git without moving an earlier key', () => {
    expect(PAGES_NAMESPACE).toBe('/pages');
    expect(CLUSTER_MESH_NAMESPACES.slice(0, 30)).toEqual([...CLUSTER_MESH_NAMESPACES_V0_3_0, CODE_GIT_NAMESPACE]);
    expect(CLUSTER_MESH_NAMESPACES[30]).toBe('/pages');
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).not.toContain('/pages');
    expect(isClusterMeshNamespace('/pages')).toBe(true);
    expect(isLegacyClusterMeshNamespaceV030('/pages')).toBe(false);
    // An N-1 client whose closed set predates /pages refuses it explicitly.
    expect(
      negotiateNamespaceCapabilities({ namespace: '/pages', supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0 }),
    ).toMatchObject({ ok: false, status: 'incompatible', reason: 'unsupported_namespace', namespace: '/pages' });
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/pages',
        clientVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
        supportedNamespaces: CLUSTER_MESH_NAMESPACES,
      }),
    ).toMatchObject({ ok: true, status: 'compatible', namespace: '/pages', contractVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION });
  });

  it('should append /feedbacks after /pages without moving an earlier key', () => {
    expect(FEEDBACKS_NAMESPACE).toBe('/feedbacks');
    expect(CLUSTER_MESH_NAMESPACES.slice(0, 31)).toEqual([...CLUSTER_MESH_NAMESPACES_V0_3_0, CODE_GIT_NAMESPACE, PAGES_NAMESPACE]);
    expect(CLUSTER_MESH_NAMESPACES[31]).toBe('/feedbacks');
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).not.toContain('/feedbacks');
    expect(isClusterMeshNamespace('/feedbacks')).toBe(true);
    expect(isLegacyClusterMeshNamespaceV030('/feedbacks')).toBe(false);
    // An N-1 client whose closed set predates /feedbacks refuses it explicitly.
    expect(
      negotiateNamespaceCapabilities({ namespace: '/feedbacks', supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0 }),
    ).toMatchObject({ ok: false, status: 'incompatible', reason: 'unsupported_namespace', namespace: '/feedbacks' });
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/feedbacks',
        clientVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION,
        supportedNamespaces: CLUSTER_MESH_NAMESPACES,
      }),
    ).toMatchObject({ ok: true, status: 'compatible', namespace: '/feedbacks', contractVersion: CLUSTER_MESH_NAMESPACE_CONTRACT_VERSION });
  });

  it.each(DISABLEABLE_NAMESPACES)('should prepare %s as an unmounted contract namespace', (namespace) => {
    expect(CLUSTER_MESH_NAMESPACES).toContain(namespace);
    const module: ClusterMeshNamespaceModule = disabledNamespaceModule(namespace);
    expect(module.namespace).toBe(namespace);
    expect(module.enabled).toBe(false);
    expect(() => module.createRouter({
      context: { async verify() { throw new Error('not invoked'); } },
      receipts: { append: async () => undefined },
    })).toThrow(`Cluster Mesh namespace ${namespace} is disabled`);
  });

  it('should mount only contract keys and keep /pages and /feedbacks unmounted in the API registry', () => {
    const mounted = mountedNamespaces();
    // Guard the source scan itself: the API registry declares 28 namespace registrations.
    expect(mounted).toHaveLength(28);
    for (const namespace of mounted) expect(CLUSTER_MESH_NAMESPACES).toContain(namespace);
    // Pages and feedbacks boundary registrations are deferred: the contract declares them, the registry does not mount them.
    expect(mounted).not.toContain('/pages');
    expect(mounted).not.toContain('/feedbacks');
    const unmounted = CLUSTER_MESH_NAMESPACES.filter((namespace) => !mounted.includes(namespace));
    expect([...unmounted]).toEqual(['/focus', '/code-git', '/pages', '/feedbacks']);
    for (const namespace of DISABLEABLE_NAMESPACES.filter((entry) => entry !== '/pages')) {
      expect(mounted).toContain(namespace);
    }
  });

  it('should construct a module with synthetic injected ports', () => {
    const context: VerifiedInvocationContextPort = {
      async verify(input) {
        return {
          ...input,
          principal: {
            principalId: 'workload-1',
            kind: 'workload',
            verifierId: 'verifier-1',
          },
          workspace: {
            bindingId: 'binding-1',
            workspaceId: 'workspace-1',
            revision: 'revision-1',
          },
          scopes: [],
          policyRevision: 'policy-1',
          issuedAt: '2026-08-30T12:00:00.000Z',
        };
      },
    };
    const receipts: InvocationReceiptPort = { append: vi.fn(async () => undefined) };
    const sessionModule: ClusterMeshNamespaceModule<
      { readonly mount: string },
      VerifiedInvocationContextPort,
      InvocationReceiptPort
    > = {
      namespace: '/session',
      enabled: true,
      createRouter: () => ({ mount: '/session' }),
    };
    const codeGitModule: ClusterMeshNamespaceModule<
      { readonly mount: string },
      VerifiedInvocationContextPort,
      InvocationReceiptPort
    > = {
      namespace: '/code-git',
      enabled: true,
      createRouter: () => ({ mount: '/code-git' }),
    };

    expect(sessionModule.createRouter({ context, receipts })).toEqual({ mount: '/session' });
    expect(codeGitModule.createRouter({ context, receipts })).toEqual({ mount: '/code-git' });
  });
});
