import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { RemoteFeatureInput, RemoteFeatureModule } from './feature.ts';

// Types of `#cluster-mesh/upgrade-bridge` (package.json, "imports"), the part of
// `@sentropic/cluster-mesh/hono/upgrade-bridge` this package calls. The
// published 0.30.18 has no such export, so the compiler cannot read it from the
// installed package; `tests/packed/upgrade-bridge.types.ts` checks this file
// against the packed candidate. Both go away with the 0.30.19 pin.
export interface ClusterMeshUpgradeBridgeOptions extends Pick<RemoteFeatureInput, 'context' | 'receipts'> {
  readonly namespaces: readonly RemoteFeatureModule[];
  readonly mounts?: Readonly<Record<'/apps', string>>;
  readonly generationId?: string;
  readonly accept?: () => boolean;
  readonly signal?: AbortSignal;
  readonly log?: (message: string) => void;
}

export interface ClusterMeshUpgradeBridge {
  readonly paths: readonly string[];
  handle(request: IncomingMessage, socket: Duplex, head: Buffer): void;
}

export declare function createClusterMeshUpgradeBridge(
  options: ClusterMeshUpgradeBridgeOptions,
): ClusterMeshUpgradeBridge;
