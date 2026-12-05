import type { WORKSPACE_STORE_VERSION, WorkspaceStoreRecipeV1, WorkspaceStoreScopeV1 } from './identity.js';

export interface WorkspaceStoreHandleV1 {
  readonly version: typeof WORKSPACE_STORE_VERSION;
  readonly scope: WorkspaceStoreScopeV1;
  readonly storeKey: string;
  readonly treeGeneration: string;
  readonly reservationId: string;
  readonly expiresAtMs: number;
}

export interface WorkspaceStoreLaneOwnerV1 {
  readonly sessionId: string;
  readonly laneId: string;
}

export type WorkspaceStoreMountV1 = { readonly readOnly: true } & (
  | { readonly kind: 'local'; readonly path: string }
  | { readonly kind: 'volume'; readonly volume: string; readonly subpath: string }
  | { readonly kind: 'oci'; readonly manifestDigest: string; readonly path: string }
);

export type WorkspaceStoreOutcomeV1<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: {
    readonly code: 'capacity' | 'integrity' | 'incompatible' | 'unavailable' | 'reservation_expired'
      | 'stale_generation' | 'detach_required';
    readonly message: string;
  } };

export interface WorkspaceStoreGcV1 {
  readonly reclaimed: number;
  readonly pending: number;
  readonly protected: number;
  readonly blocked: number;
  /** Allocated bytes reclaimed, or projected bytes for a dry run. */
  readonly bytes: number;
}

export interface WorkspaceStorePortsV1 {
  /** Reserve a verified generation. Retries with the same scoped request ID reuse the reservation. */
  ensure(lockHash: string, recipe: WorkspaceStoreRecipeV1, scope: WorkspaceStoreScopeV1, requestId: string): Promise<WorkspaceStoreOutcomeV1<WorkspaceStoreHandleV1>>;
  /** Convert under the GC lock. Replay for the same lane, generation and tree returns the original lease and mount. */
  lease(handle: WorkspaceStoreHandleV1, owner: WorkspaceStoreLaneOwnerV1, generation: number): Promise<WorkspaceStoreOutcomeV1<{ readonly leaseId: string; readonly mount: WorkspaceStoreMountV1 }>>;
  /** Replayable CAS to the next lane generation. Keep the tree and all predecessor readers pinned. */
  transfer(leaseId: string, expectedGeneration: number, nextGeneration: number): Promise<WorkspaceStoreOutcomeV1<void>>;
  /** The lane generation fences renewals and releases. Expiry requests reconciliation. */
  renew(leaseId: string, generation: number): Promise<WorkspaceStoreOutcomeV1<{ readonly expiresAtMs: number }>>;
  /** Release only after broker authority confirms every reader detached, including predecessors. Replay returns the recorded outcome. */
  release(leaseId: string, generation: number): Promise<WorkspaceStoreOutcomeV1<void>>;
  /** Protect reservations, build and teardown pins, active leases and resumable lanes. Dry runs are read-only. */
  gc(scope: WorkspaceStoreScopeV1, budgetBytes: number, dryRun: boolean): Promise<WorkspaceStoreOutcomeV1<WorkspaceStoreGcV1>>;
}
