import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import {
  CLUSTER_MESH_NAMESPACES,
  type ClusterMeshNamespaceModule,
  type VerifiedInvocationContextPort,
} from '../../contracts/src/index.js';
import type { InvocationReceiptPort } from '../../events/src/index.js';
import { disabledNamespaceModule } from '../src/compose/disabled.js';

// Independently enumerated expectation: the full declared contract, in declaration order.
// Comparing against this list (not a count plus membership) is what makes an existing key
// impossible to replace silently, and the last entry what makes `/pages` additive.
const EXPECTED_NAMESPACES = [
  '/mcp',
  '/gw',
  '/focus',
  '/llm-mesh',
  '/track',
  '/memory',
  '/session',
  '/oauth',
  '/auth',
  '/workflows',
  '/agents',
  '/cli',
  '/chat',
  '/streams',
  '/comments',
  '/locks',
  '/business',
  '/analytics',
  '/workspaces',
  '/config',
  '/documents',
  '/transfers',
  '/connectors',
  '/clients',
  '/admin',
  '/health',
  '/apps',
  '/catalog',
  '/resources',
  '/pages',
] as const;

// The four namespaces a composition may intentionally prepare as unmounted.
const DISABLEABLE_NAMESPACES = ['/llm-mesh', '/gw', '/memory', '/pages'] as const;

// API registrations are mounted namespaces. Read as source text: importing `api/src/app.ts`
// would pull the product service graph into a package test.
const MOUNTED_NAMESPACE_PATTERN = /namespace: '(\/[a-z-]+)'/gu;

const mountedNamespaces = (): string[] => {
  const source = readFileSync(new URL('../../../api/src/app.ts', import.meta.url), 'utf8');
  return [...source.matchAll(MOUNTED_NAMESPACE_PATTERN)].map((match) => match[1]!);
};

describe('cluster mesh namespace module contract', () => {
  it('should declare exactly the independently enumerated 30 namespace keys', () => {
    expect([...CLUSTER_MESH_NAMESPACES]).toEqual([...EXPECTED_NAMESPACES]);
    expect(new Set(CLUSTER_MESH_NAMESPACES).size).toBe(EXPECTED_NAMESPACES.length);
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

  it('should mount only contract keys and keep /pages unmounted in the API registry', () => {
    const mounted = mountedNamespaces();
    // Guard the source scan itself: 8 prefix-mounted plus 20 root-mounted registrations.
    expect(mounted).toHaveLength(28);
    for (const namespace of mounted) expect(CLUSTER_MESH_NAMESPACES).toContain(namespace);
    // Pages boundary registration is deferred: the contract declares it, the registry does not mount it.
    expect(mounted).not.toContain('/pages');
    const unmounted = CLUSTER_MESH_NAMESPACES.filter((namespace) => !mounted.includes(namespace));
    expect([...unmounted]).toEqual(['/focus', '/pages']);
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
    const module: ClusterMeshNamespaceModule<
      { readonly mount: string },
      VerifiedInvocationContextPort,
      InvocationReceiptPort
    > = {
      namespace: '/session',
      enabled: true,
      createRouter: () => ({ mount: '/session' }),
    };

    expect(module.createRouter({ context, receipts })).toEqual({ mount: '/session' });
  });
});
