// Compiled by `tsconfig.packed.json` only, over the packed cluster-mesh
// candidate: the real export must satisfy the declaration the sources use.
import { createClusterMeshUpgradeBridge } from '@sentropic/cluster-mesh/hono/upgrade-bridge';
import type * as declared from '#cluster-mesh/upgrade-bridge';

createClusterMeshUpgradeBridge satisfies typeof declared.createClusterMeshUpgradeBridge;

// The declaration is a real type, not an unresolved `any`.
// @ts-expect-error `namespaces`, `context` and `receipts` are required.
({}) satisfies declared.ClusterMeshUpgradeBridgeOptions;
