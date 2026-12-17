// MEM-C1: the durable, audited opt-in of one workspace into journal capture.
// No record means not enrolled. A change needs a verified mandate of that very
// workspace with the lifecycle right, and commits the new state, its audit
// entry and its replay receipt in one transaction.
import { createHash } from 'node:crypto';
import { encodeCompoundKey, type StorageScope } from '../storage/contracts.js';
import { SessionDbTransientError, sessionDbUnit, transactOrAnswer, type SessionDbKernelPort } from '../session-db/kernel.js';
import { WORKSPACE_ENROLLMENT_AUDIT_CHAIN } from '../session-db/open.js';
import { verifyH2AMandateCarrier, type H2AMandateTrustRootPort } from '../runtime/h2a-mandate-verifier.js';
import {
  ClusterMeshMemoryDegradedError, MemoryAccessInputError, MemoryAccessUnauthorizedError, type MemoryAccessAuthorityRequest,
} from '../memory/access-port.js';

/** The right that opts a workspace in or out of journal capture. */
export const WORKSPACE_ENROLLMENT_RIGHT = 'memory:lifecycle';

export interface WorkspaceEnrollmentStatus {
  readonly enrolled: boolean;
  /** 0 before the first decision, then one per recorded decision. */
  readonly revision: number;
  readonly changedAt?: string;
}

export interface WorkspaceEnrollmentRequest {
  readonly enrolled: boolean;
  readonly idempotencyKey: string;
  readonly reasonRef: string;
}

export interface WorkspaceEnrollmentAuditEntry extends Required<WorkspaceEnrollmentStatus> {
  readonly idempotencyKey: string;
  readonly reasonRef: string;
  readonly instance: string;
  readonly mandateId: string;
  readonly mandateDigest: string;
}

export interface WorkspaceEnrollment {
  status(): Promise<WorkspaceEnrollmentStatus>;
  set(request: WorkspaceEnrollmentRequest, authority: MemoryAccessAuthorityRequest): Promise<WorkspaceEnrollmentAuditEntry>;
  audit(): Promise<readonly WorkspaceEnrollmentAuditEntry[]>;
}

const sha256 = (data: string): string => createHash('sha256').update(data, 'utf8').digest('hex');
const isRef = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 256 && !value.includes('\0');

const degradable = async <T>(operation: () => Promise<T>): Promise<T> => {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof SessionDbTransientError) throw new ClusterMeshMemoryDegradedError(error.message);
    throw error;
  }
};

export const createWorkspaceEnrollment = (options: {
  readonly kernel: SessionDbKernelPort; readonly scope: StorageScope; readonly trustRoot: H2AMandateTrustRootPort; readonly clock: () => string;
}): WorkspaceEnrollment => {
  const { kernel, scope, clock } = options;
  const stateKey = encodeCompoundKey(['memory-workspace-enrollment-v1', scope.tenantId, scope.workspaceId]);
  const status = (): Promise<WorkspaceEnrollmentStatus> => degradable(async () => {
    const row = await kernel.readAggregate(stateKey);
    return row === null ? { enrolled: false, revision: 0 } : JSON.parse(row.value.data) as WorkspaceEnrollmentStatus;
  });
  return Object.freeze({
    status,
    set: async (request: WorkspaceEnrollmentRequest, authority: MemoryAccessAuthorityRequest) => {
      const verified = await verifyH2AMandateCarrier(authority?.carrier, options.trustRoot, { now: clock() });
      if (!verified.ok) throw new MemoryAccessUnauthorizedError(`mandate verification refused: ${verified.code} (${verified.reason})`);
      const { mandate } = verified;
      if (mandate.scope !== scope.workspaceId || !mandate.rights.includes(WORKSPACE_ENROLLMENT_RIGHT)) {
        throw new MemoryAccessUnauthorizedError(`workspace enrollment requires ${WORKSPACE_ENROLLMENT_RIGHT} on that workspace`);
      }
      if (request === null || typeof request !== 'object' || typeof request.enrolled !== 'boolean'
        || !isRef(request.idempotencyKey) || !isRef(request.reasonRef)) {
        throw new MemoryAccessInputError('workspace enrollment requires enrolled, idempotencyKey and reasonRef');
      }
      const { enrolled, idempotencyKey, reasonRef } = request;
      const replayKey = encodeCompoundKey(['memory-workspace-enrollment-receipt-v1', scope.tenantId, scope.workspaceId, idempotencyKey]);
      return degradable(() => transactOrAnswer<WorkspaceEnrollmentAuditEntry>(kernel, async (tx, answer) => {
        const stored = await tx.readRecord(replayKey);
        if (stored !== null) {
          const previous = JSON.parse(stored.bytes.data) as WorkspaceEnrollmentAuditEntry;
          if (previous.enrolled !== enrolled || previous.reasonRef !== reasonRef || previous.instance !== mandate.instance) {
            throw new MemoryAccessInputError('the enrollment idempotency key already identifies another decision');
          }
          return answer(previous);
        }
        const current = await tx.readAggregate(stateKey);
        const entry: WorkspaceEnrollmentAuditEntry = { enrolled, revision: (current?.version ?? 0) + 1, changedAt: clock(),
          idempotencyKey, reasonRef, instance: mandate.instance, mandateId: mandate.mandateId, mandateDigest: mandate.envelopeDigest };
        const data = JSON.stringify(entry);
        const head = await tx.readHead(WORKSPACE_ENROLLMENT_AUDIT_CHAIN);
        await tx.apply(sessionDbUnit({
          records: [{ key: replayKey, bytes: { format: 'utf8', data }, contentHash: `sha256:${sha256(data)}` }],
          updates: [{ key: stateKey, version: entry.revision, value: { format: 'utf8',
            data: JSON.stringify({ enrolled, revision: entry.revision, changedAt: entry.changedAt }) } }],
          appends: [{ chainId: WORKSPACE_ENROLLMENT_AUDIT_CHAIN, record: { id: `enrollment-${entry.revision}`, bytes: data, hash: sha256(data) },
            expectation: head === null ? { kind: 'absent', allocation: '0' } : { kind: 'head', hash: head } }],
        }));
        return entry;
      }));
    },
    audit: () => degradable(async () =>
      (await kernel.readChain(WORKSPACE_ENROLLMENT_AUDIT_CHAIN)).map((row) => JSON.parse(row.bytes) as WorkspaceEnrollmentAuditEntry)),
  });
};
