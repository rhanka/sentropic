import type { ClusterMeshNamespace } from '@sentropic/contracts';
import type { InvocationReceiptPort } from '@sentropic/events';
import type { ClusterMeshRegistration, RegistrationLookupPort } from '../runtime/registration.js';

export interface StoredClusterMeshGeneration {
  readonly generationId: string;
  readonly status: 'starting' | 'active' | 'draining' | 'stopped' | 'lost';
  readonly supervisorRef: string;
  readonly supervisorLeaseExpiresAt: string;
  readonly maxConcurrent: number;
  readonly poolSize: number;
  readonly stoppedAt?: string;
}

export interface StoredCapacityLease {
  readonly leaseId: string;
  readonly generationId: string;
  readonly subjectRef: string;
  readonly status: 'reserved' | 'active' | 'released' | 'expired';
  readonly expiresAt: string;
  readonly leaseExpiresAt: string;
  readonly releasedAt?: string;
}

export type StoredCapacityReservationResult =
  | { readonly ok: true; readonly outcome: 'reserved' | 'idempotent_retry' }
  | {
      readonly ok: false;
      readonly reason: 'capacity_exhausted' | 'generation_unavailable' | 'reservation_conflict';
    };

export interface StoredMcpServer {
  readonly serverId: string;
  readonly generationId: string;
  readonly supervisorRef: string;
  readonly status: 'starting' | 'active' | 'stopped' | 'lost';
  readonly leaseExpiresAt: string;
}

export interface StoredClusterMeshCommand {
  readonly commandId: string;
  readonly generationId: string;
  readonly targetRegistrationId: string;
  readonly idempotencyKey: string;
  readonly action: 'drive' | 'wake' | 'relaunch';
  readonly status: 'pending' | 'accepted' | 'refused' | 'acted' | 'deferred' | 'failed';
  readonly refusalReason?: string;
  readonly actedAt?: string;
}

export interface ClusterMeshRuntimeStore extends RegistrationLookupPort, InvocationReceiptPort {
  saveGeneration(generation: StoredClusterMeshGeneration): Promise<void>;
  saveRegistration(registration: ClusterMeshRegistration): Promise<void>;
  markRegistrationLost(registrationId: string, lostAt: string): Promise<boolean>;
  reserveCapacity(lease: StoredCapacityLease): Promise<StoredCapacityReservationResult>;
  reclaimExpiredCapacity(now: string): Promise<number>;
  saveMcpServer(server: StoredMcpServer): Promise<void>;
  enqueueCommand(command: StoredClusterMeshCommand): Promise<boolean>;
  updateCommand(
    commandId: string,
    update: Pick<StoredClusterMeshCommand, 'status' | 'refusalReason' | 'actedAt'>,
  ): Promise<boolean>;
}

export interface NamespaceCutoverKey {
  readonly compositionRoot: 'product' | 'auth-idp';
  readonly namespace: ClusterMeshNamespace;
}

export interface NamespaceCutoverRecord extends NamespaceCutoverKey {
  readonly selectedGenerationId: string;
  readonly previousGenerationId?: string;
  readonly activeAuthor: string;
  readonly status: 'shadow' | 'active' | 'rolled_back' | 'disabled';
  readonly shadowComparison?: unknown;
  readonly rollbackCheckpoint?: unknown;
  readonly activatedAt?: string;
}

export interface ClusterMeshCutoverStore {
  find(key: NamespaceCutoverKey): Promise<NamespaceCutoverRecord | null>;
  activate(record: NamespaceCutoverRecord): Promise<void>;
  rollback(key: NamespaceCutoverKey, selectedGenerationId: string): Promise<void>;
}

export interface ClusterMeshBackfillPort {
  verifyFromEmpty(): Promise<{
    readonly strategy: 'N-A-from-empty';
    readonly sourceRows: 0;
    readonly migratedRows: 0;
  }>;
}

export interface ClusterMeshRollbackVerificationPort {
  verifyRollback(key: NamespaceCutoverKey): Promise<{
    readonly reversible: boolean;
    readonly selectedGenerationId?: string;
  }>;
}

export type ExecutionSessionStatus =
  | 'pending' | 'active' | 'quiescing' | 'checkpointed' | 'transferring' | 'suspended' | 'closed';

/** Versioned stored execution session carrying DESIGN §5.1 identities and explicit generation bindings. */
export interface StoredExecutionSessionV1 {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly tenantId: string;
  readonly repositoryId: string;
  readonly workspaceId: string;
  readonly laneId: string;
  readonly principalId: string;
  readonly agentInstanceId: string;
  readonly generationId: string;
  readonly executionGeneration: number;
  readonly podUid?: string;
  readonly registrationId?: string;
  readonly ptyIncarnation?: string;
  readonly providerAccountId?: string;
  readonly providerConversationId?: string;
  readonly status: ExecutionSessionStatus;
  readonly transitionRevision: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

/** Creation input for a stored execution session; the database assigns `transitionRevision`. */
export type CreateStoredExecutionSessionV1 = Omit<StoredExecutionSessionV1, 'transitionRevision'>;

type AssertTrue<T extends true> = T;

/** Compile-time assertion: a stored session omitting `transitionRevision` must not typecheck. */
type TransitionRevisionIsRequired = AssertTrue<
  Omit<StoredExecutionSessionV1, 'transitionRevision'> extends StoredExecutionSessionV1 ? false : true
>;

export const MAX_EXECUTION_TRANSITION_REVISION = 9_223_372_036_854_775_807n;
const CANONICAL_REVISION_RE = /^(?:0|[1-9][0-9]*)$/;
const MAX_REVISION_LENGTH = 19;

/** Parses a canonical unsigned decimal transition revision within signed BIGINT bounds. */
export function parseExecutionTransitionRevision(value: unknown): bigint | null {
  if (typeof value !== 'string' || value.length > MAX_REVISION_LENGTH) return null;
  if (!CANONICAL_REVISION_RE.test(value)) return null;
  const parsed = BigInt(value);
  return parsed >= 0n && parsed <= MAX_EXECUTION_TRANSITION_REVISION ? parsed : null;
}

const MAX_EXECUTION_GENERATION = 2_147_483_647;
const isBlank = (v: unknown): boolean => typeof v !== 'string' || v.trim().length === 0;

export type ExecutionSessionGenerationReason =
  | 'invalid_schema_version' | 'missing_generation_id' | 'missing_principal_id' | 'invalid_execution_generation';

/** Refusal raised when an execution session record lacks a valid schema, principal or generation binding. */
export class ExecutionSessionGenerationError extends Error {
  readonly code = 'execution_session_generation_required';
  constructor(public readonly reason: ExecutionSessionGenerationReason) {
    super(`Execution session generation binding invalid: ${reason}`);
    this.name = 'ExecutionSessionGenerationError';
  }
}

export const isExecutionSessionGenerationError = (e: unknown): e is ExecutionSessionGenerationError =>
  e instanceof ExecutionSessionGenerationError;

/** Validates schema version, principal and dual generation bindings before persisting an execution session. */
export function assertStoredExecutionSessionV1(session: CreateStoredExecutionSessionV1): CreateStoredExecutionSessionV1 {
  if (session.schemaVersion !== 1) throw new ExecutionSessionGenerationError('invalid_schema_version');
  if (isBlank(session.principalId)) throw new ExecutionSessionGenerationError('missing_principal_id');
  if (isBlank(session.generationId)) throw new ExecutionSessionGenerationError('missing_generation_id');
  if (
    !Number.isSafeInteger(session.executionGeneration)
    || session.executionGeneration < 1
    || session.executionGeneration > MAX_EXECUTION_GENERATION
  ) {
    throw new ExecutionSessionGenerationError('invalid_execution_generation');
  }
  return session;
}

/** Persistence port for versioned execution sessions (lot E2a). */
export interface ExecutionSessionStore {
  createSession(session: CreateStoredExecutionSessionV1): Promise<StoredExecutionSessionV1>;
  findSession(sessionId: string): Promise<StoredExecutionSessionV1 | null>;
}

/** Wraps an execution session store to refuse records missing a valid generation binding. */
export function withExecutionSessionGenerationGuard(store: ExecutionSessionStore): ExecutionSessionStore {
  return {
    createSession: async (session) => store.createSession(assertStoredExecutionSessionV1(session)),
    findSession: (sessionId) => store.findSession(sessionId),
  };
}

export interface ClusterMeshPersistencePorts {
  readonly runtime: ClusterMeshRuntimeStore;
  readonly cutovers: ClusterMeshCutoverStore;
  readonly backfill: ClusterMeshBackfillPort;
  readonly rollback: ClusterMeshRollbackVerificationPort;
  readonly executionSessions?: ExecutionSessionStore;
}

export type ClusterMeshPersistenceBinding =
  | { readonly mode: 'LOCAL_ONLY'; readonly local: ClusterMeshPersistencePorts }
  | { readonly mode: 'DURABLE'; readonly durable: ClusterMeshPersistencePorts };

export function selectClusterMeshPersistence(binding: ClusterMeshPersistenceBinding) {
  return binding.mode === 'LOCAL_ONLY' ? binding.local : binding.durable;
}
