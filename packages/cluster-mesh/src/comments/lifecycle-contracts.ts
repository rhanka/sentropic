import type {
  CapacityDescriptor,
  CapabilityCheckPort,
  ResourceResolverPort,
  DecisionResolutionPort,
  ResourceRef,
  LifecycleEventRecord,
  LifecycleObjectKind,
  ArchiveKind,
} from '@sentropic/comments';
/** What the host's authorship port decides on: one principal acting on another's object. */
export interface CommentsAuthorshipRequest {
  readonly principal: string;
  /** The principal who registered the object's first revision. */
  readonly author: string;
  readonly objectKind: LifecycleObjectKind;
  readonly objectId: string;
  readonly action: 'archive' | 'restore' | 'tombstone';
  /** For restore, the kind of the archive it would undo; for archive, the requested one. */
  readonly archiveKind: ArchiveKind | null;
  /** For restore only: the principal who set the archive being undone, when there is one. */
  readonly archivedBy?: string | null;
  readonly targets: readonly ResourceRef[];
}
export interface CommentsAuthorshipPort {
  check(request: CommentsAuthorshipRequest): Promise<boolean>;
}
export interface CommentsServiceOptions {
  readonly capacity: CapacityDescriptor;
  readonly capabilities: CapabilityCheckPort;
  readonly resolver: ResourceResolverPort;
  readonly decisions?: DecisionResolutionPort;
  /** Optional: without it lifecycle commands keep capability-only authority. */
  readonly authorship?: CommentsAuthorshipPort;
  readonly clock: { now(): number };
}
export interface CommentsLifecycleControl {
  readonly targets: readonly ResourceRef[];
  readonly tombstoned: boolean;
  readonly intentId: string | null;
  readonly candidate?: LifecycleEventRecord;
  readonly outcomeHash?: string;
}
export interface CommentsLifecycleResult {
  readonly hash: string;
  readonly objectKind: string;
  readonly objectId: string;
  readonly action: string;
  readonly intentId: string | null;
}
export const lifecycleControlKey = (target: string): string =>
  JSON.stringify(['comments-lifecycle-control-v1', target]);
export const purgeControlKey = (intent: string): string => JSON.stringify(['comments-purge-control-v1', intent]);
