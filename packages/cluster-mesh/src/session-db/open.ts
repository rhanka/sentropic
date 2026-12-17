// MEM-C1: open the durable session-db of the memory service on either kernel.
// On PostgreSQL the session-db module lives in the schema that also holds the
// governed engram-memory store: one database, one backup, one restart.
import { createHash } from 'node:crypto';
import type { ScopeGrant } from '../storage/authority.js';
import type { StorageScope } from '../storage/contracts.js';
import type { ModuleDescriptor } from '../storage/descriptor.js';
import { createSqliteKernel, type SqliteKernelOptions } from '../storage/sqlite/index.js';
import { createPostgresKernel, type InjectedPgDriver, type PgAsset, type PgHostHistory, type PgLayout } from '../storage/postgres/index.js';
import { decodePgJson, decodePgUtf8 } from '../storage/postgres/codec.js';
import { quotePgIdentifier, type PgRegisteredQuery } from '../storage/postgres/protocol.js';
import type { AtomicNeutralOutboxCapability } from '../memory/access-port.js';
import { createSessionDbKernelPort, type SessionDbKernelPort } from './kernel.js';

/** Chains of the session-db module a snapshot resync lists. */
export const MEMORY_PROJECTION_OUTBOX_CHAIN = 'memory-projection-outbox';
export const SESSION_FRONT_OUTBOX_CHAIN = 'session-front-outbox';
export const WORKSPACE_ENROLLMENT_AUDIT_CHAIN = 'memory-workspace-enrollment-audit';
const SESSION_DB_CHAINS = Object.freeze([
  MEMORY_PROJECTION_OUTBOX_CHAIN, SESSION_FRONT_OUTBOX_CHAIN, WORKSPACE_ENROLLMENT_AUDIT_CHAIN,
]);

export interface MemoryServiceSessionDb {
  readonly kernel: SessionDbKernelPort;
  /** The scope-outbox-v1 artifact of the very runtime `kernel` is bound to. */
  readonly outbox: AtomicNeutralOutboxCapability;
  readonly scope: StorageScope;
  /** PostgreSQL only: where the governed store must live to share the substrate. */
  readonly substrate?: { readonly driver: InjectedPgDriver; readonly schemaName: string };
  close(): Promise<void>;
}

const sessionDbGrant = (scope: StorageScope, principalId: string): ScopeGrant<unknown> => ({
  token: `session-db:${createHash('sha256').update(JSON.stringify([scope.tenantId, scope.workspaceId, principalId]), 'utf8').digest('hex')}`,
  moduleId: 'session-db', scope: { tenantId: scope.tenantId, workspaceId: scope.workspaceId }, principalId,
  operations: ['read', 'write', 'maintain'], issuer: 'sentropic.cluster-mesh.memory', authorityRevision: '1', policyRevision: '1',
  moduleAuthority: null, lifetime: { kind: 'invocation', invocationId: 'memory-service' },
});

interface BoundSessionDb extends SessionDbKernelPort {
  capability(profile: 'scope-outbox-v1'): unknown;
}

export const openSqliteSessionDb = (options: {
  readonly path: string; readonly scope: StorageScope; readonly principalId: string; readonly open?: SqliteKernelOptions['open'];
}): MemoryServiceSessionDb => {
  const kernel = createSqliteKernel({ path: options.path, moduleId: 'session-db', ...(options.open === undefined ? {} : { open: options.open }) });
  try {
    const bound = kernel.bindNew(sessionDbGrant(options.scope, options.principalId)) as unknown as BoundSessionDb;
    const port = createSessionDbKernelPort(bound);
    return Object.freeze({
      kernel: port,
      outbox: bound.capability('scope-outbox-v1') as AtomicNeutralOutboxCapability,
      scope: options.scope,
      close: async () => {
        await port.shut();
        kernel.close();
      },
    });
  } catch (error) {
    kernel.close();
    throw error;
  }
};

/** The resync query of the module: the current head of each session-db chain. */
const sessionDbChainIndex: PgRegisteredQuery = async (_input, context) => {
  const schema = quotePgIdentifier(context.layout.dataSchema);
  const records: unknown[] = [];
  for (const chainId of SESSION_DB_CHAINS) {
    const row = (await context.session.execute({
      text: `SELECT ${schema}.map_get($1::bigint,$2) AS value`, values: [context.root, JSON.stringify(['chain', chainId])],
    })).rows[0];
    if (row?.value == null) continue;
    const chain = decodePgJson<{ readonly head: string; readonly allocation: string }>(decodePgUtf8(row.value));
    records.push({ chainId, headHash: chain.head, allocation: chain.allocation });
  }
  return { records, nextCursor: null };
};

const descriptorBody = {
  contractVersion: '1', schemaVersions: ['session-db-1'], requiredProfiles: ['atomic-units-v1', 'immutable-chains-v1', 'scope-outbox-v1'],
  optionalProfiles: [], chainKinds: SESSION_DB_CHAINS, queryNames: ['scope-chain-index'], boundaries: ['scope-root'],
  pageLimits: { maxRecords: 100, maxEncodedBytes: 1_048_576 },
};
export const SESSION_DB_DESCRIPTOR: ModuleDescriptor = Object.freeze({
  ...descriptorBody,
  contractDigest: createHash('sha256').update(JSON.stringify(['session-db-descriptor', 'v1', descriptorBody]), 'utf8').digest('hex'),
});

export const openPostgresSessionDb = async (options: {
  readonly driver: InjectedPgDriver; readonly layout: PgLayout; readonly history: PgHostHistory;
  /** The installed asset set of the schema (the memory registration's when it hosts the governed store). */
  readonly assets: readonly PgAsset[];
  readonly cursorSecret: string; readonly scope: StorageScope; readonly principalId: string;
}): Promise<MemoryServiceSessionDb> => {
  const kernel = await createPostgresKernel({
    moduleId: 'session-db', driver: options.driver, layout: options.layout, history: options.history, assets: options.assets,
    cursorSecret: options.cursorSecret, descriptor: SESSION_DB_DESCRIPTOR, queries: { 'scope-chain-index': sessionDbChainIndex },
  });
  const bound = await kernel.bindNew(sessionDbGrant(options.scope, options.principalId));
  const port = createSessionDbKernelPort(bound);
  return Object.freeze({
    kernel: port,
    outbox: bound.capability('scope-outbox-v1') as unknown as AtomicNeutralOutboxCapability,
    scope: options.scope,
    substrate: Object.freeze({ driver: options.driver, schemaName: options.layout.dataSchema }),
    // The host owns the pool behind the driver; the kernel itself retains nothing to release.
    close: () => port.shut(),
  });
};
