import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_MESH_NAMESPACES,
  CLUSTER_MESH_NAMESPACES_V0_3_0,
  CODE_GIT_CAPABILITIES,
  CODE_GIT_CONTRACT_VERSION,
  CODE_GIT_N_N1_NEGOTIATION_FIXTURES,
  CODE_GIT_NAMESPACE,
  isClusterMeshNamespace,
  isCodeGitCapability,
  MEMORY_NAMESPACE,
  negotiateNamespaceCapabilities,
  type ClusterMeshNamespaceModule,
  type VerifiedInvocationContextPort,
} from '../../contracts/src/index.js';
import type { InvocationReceiptPort } from '../../events/src/index.js';

describe('cluster mesh namespace module contract', () => {
  it('existing namespaces and memory restrictions remain unchanged', () => {
    expect(Object.isFrozen(CLUSTER_MESH_NAMESPACES_V0_3_0)).toBe(true);
    expect(Object.isFrozen(CLUSTER_MESH_NAMESPACES)).toBe(true);
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).toHaveLength(29);
    expect(new Set(CLUSTER_MESH_NAMESPACES_V0_3_0).size).toBe(29);
    expect(CLUSTER_MESH_NAMESPACES.slice(0, 29)).toEqual(CLUSTER_MESH_NAMESPACES_V0_3_0);
    expect(CLUSTER_MESH_NAMESPACES_V0_3_0).not.toContain('/code-git');
    expect(MEMORY_NAMESPACE).toBe('/memory');
    expect(CLUSTER_MESH_NAMESPACES).toContain('/memory');

    // Existing namespaces remain valid for N-1 clients, while /memory refuses /code-git reuse.
    expect(
      negotiateNamespaceCapabilities({
        namespace: '/session',
        clientVersion: 'cluster-mesh.namespace/0.3.0',
        supportedNamespaces: CLUSTER_MESH_NAMESPACES_V0_3_0,
      }),
    ).toMatchObject({ ok: true, status: 'compatible', namespace: '/session' });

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
    expect(CLUSTER_MESH_NAMESPACES).toHaveLength(30);
    expect(new Set(CLUSTER_MESH_NAMESPACES).size).toBe(30);
    expect(CLUSTER_MESH_NAMESPACES).toContain('/code-git');
    expect(isClusterMeshNamespace('/code-git')).toBe(true);
    expect(CODE_GIT_NAMESPACE).not.toBe(MEMORY_NAMESPACE);
    expect(Object.isFrozen(CODE_GIT_CAPABILITIES)).toBe(true);
    expect(Object.isFrozen(CODE_GIT_N_N1_NEGOTIATION_FIXTURES)).toBe(true);
    for (const cap of CODE_GIT_CAPABILITIES) {
      expect(isCodeGitCapability(cap)).toBe(true);
    }
    expect(isCodeGitCapability('memory.read')).toBe(false);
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
        clientVersion: 'cluster-mesh.namespace/0.3.0',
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
        requiredCapabilities: ['code-git.registry', 'code-git.history', 'code-git.code'],
        advertisedCapabilities: ['code-git.registry'],
      }),
    ).toMatchObject({
      ok: false,
      status: 'incompatible',
      reason: 'unsupported_capability',
      namespace: '/code-git',
      unsupportedCapabilities: ['code-git.history', 'code-git.code'],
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
    });

    // Every exported N/N-1 negotiation fixture reproduces its declared outcome deterministically.
    expect(CODE_GIT_N_N1_NEGOTIATION_FIXTURES.length).toBeGreaterThanOrEqual(6);
    for (const fixture of CODE_GIT_N_N1_NEGOTIATION_FIXTURES) {
      const actual = negotiateNamespaceCapabilities(fixture.request);
      expect(actual, fixture.id).toMatchObject(fixture.expected);
    }

    const digest = createHash('sha256')
      .update(JSON.stringify(CODE_GIT_N_N1_NEGOTIATION_FIXTURES), 'utf8')
      .digest('hex');
    expect(digest).toMatch(/^[0-9a-f]{64}$/u);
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
    const module: ClusterMeshNamespaceModule<
      { readonly mount: string },
      VerifiedInvocationContextPort,
      InvocationReceiptPort
    > = {
      namespace: '/code-git',
      enabled: true,
      createRouter: () => ({ mount: '/code-git' }),
    };

    expect(module.createRouter({ context, receipts })).toEqual({ mount: '/code-git' });
  });
});
