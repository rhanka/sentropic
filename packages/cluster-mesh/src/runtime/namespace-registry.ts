import type { ClusterMeshNamespace, ClusterMeshNamespaceModule } from '@sentropic/contracts';

export class NamespaceRegistrationError extends Error {
  readonly code = 'duplicate_cluster_mesh_namespace';

  constructor(namespace: ClusterMeshNamespace) {
    super(`Cluster mesh namespace is already registered: ${namespace}`);
    this.name = 'NamespaceRegistrationError';
  }
}

export interface NamespaceRegistry<TRouter, TContextPort, TReceiptPort, TSocket = unknown> {
  get(
    namespace: ClusterMeshNamespace,
  ): ClusterMeshNamespaceModule<TRouter, TContextPort, TReceiptPort, TSocket> | undefined;
  list(): readonly ClusterMeshNamespaceModule<TRouter, TContextPort, TReceiptPort, TSocket>[];
  enabled(): readonly ClusterMeshNamespaceModule<TRouter, TContextPort, TReceiptPort, TSocket>[];
}

export function createNamespaceRegistry<TRouter, TContextPort, TReceiptPort, TSocket = unknown>(
  modules: readonly ClusterMeshNamespaceModule<TRouter, TContextPort, TReceiptPort, TSocket>[],
): NamespaceRegistry<TRouter, TContextPort, TReceiptPort, TSocket> {
  const entries = new Map<
    ClusterMeshNamespace,
    ClusterMeshNamespaceModule<TRouter, TContextPort, TReceiptPort, TSocket>
  >();
  for (const module of modules) {
    if (entries.has(module.namespace)) throw new NamespaceRegistrationError(module.namespace);
    entries.set(module.namespace, module);
  }
  return {
    get(namespace) {
      return entries.get(namespace);
    },
    list() {
      return [...entries.values()];
    },
    enabled() {
      return [...entries.values()].filter((module) => module.enabled);
    },
  };
}
