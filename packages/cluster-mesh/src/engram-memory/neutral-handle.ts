// engram-memory fenced neutral-handle factory (E10a): builds the neutral handle
// Engram consumes from installed bytes only, through injected host ports.
import { randomUUID } from 'node:crypto';
import { MEMORY_DESCRIPTOR, MEMORY_PINNED_PROFILES } from './manifest.js';
import { MemoryHostDriverRequiredError } from './sqlite.js';
import { isStorageError, StorageDeniedError, StorageInvalidCommandError, StorageUnavailableError } from '../storage/errors.js';
import type { EncodedValue, StorageScope, WriterFence } from '../storage/contracts.js';
import type { ScopeGrant } from '../storage/authority.js';
import type { MemoryHostBinding } from './binding.js';
import {
  createMemoryNeutralTransaction, memoryNeutralFailure, neutralQueryResult,
  requireMemoryUtf8, translateMemoryAggregateRead, type MemoryKernelTransactionPort,
} from './wire-adaptation.js';
import { assertMemoryTrackOverwrite } from './postgres.js';
import type {
  NeutralAtomicUnit, NeutralCommitReceipt, NeutralMemoryHandle, NeutralModuleTransaction,
  NeutralScopeGrant, NeutralWriterFence,
} from './neutral-contract.js';

export interface MemoryNeutralBoundPort {
  transact<T>(options: unknown, operation: (tx: MemoryKernelTransactionPort) => Promise<T>):
    Promise<{ readonly value: T; readonly receipt: unknown }>;
  readAggregate(key: string): Promise<{ readonly version: number;
    readonly value: EncodedValue } | null>;
  readCommitResult(identity: string, fence: NeutralWriterFence): Promise<EncodedValue | null>;
  query(name: string, input: unknown, request: { readonly limit: number }):
    Promise<{ readonly records: readonly unknown[] }>;
}
export interface MemoryNeutralKernelPort {
  bind(grant: ScopeGrant<unknown>): Promise<MemoryNeutralBoundPort>;
  readonly ownership: {
    readonly handle: { readonly instanceId: string; readonly storageEpoch: string };
    verify(session: MemoryNeutralHostSession): Promise<void>; release(): Promise<void>;
  } | null;
  provisionFence(grant: ScopeGrant<unknown>, fence: WriterFence): Promise<void>;
}
export interface MemoryNeutralHostSession {
  execute(statement: { readonly text: string; readonly values: readonly unknown[] }):
    Promise<{ readonly rows: readonly Readonly<Record<string, unknown>>[] }>;
}
export interface MemoryNeutralHostDriver {
  transaction<T>(options: { readonly isolation: 'serializable'; readonly readOnly: boolean;
    readonly deadlineMs: number }, operation: (session: MemoryNeutralHostSession) => Promise<T>): Promise<T>;
}
export interface CreateMemoryNeutralHandleInput {
  readonly kernel: MemoryNeutralKernelPort; readonly binding: MemoryHostBinding;
  readonly driver: MemoryNeutralHostDriver; readonly schemaName: string; readonly scope?: StorageScope;
  /** Serving backend class (closed G5 set). The pg path is the default and stays byte-identical. */
  readonly backend?: 'sqlite' | 'postgres';
}
export interface MemoryNeutralHandleAssembly {
  readonly handle: NeutralMemoryHandle;
  readonly getFence: () => NeutralWriterFence | undefined; readonly units: NeutralAtomicUnit[];
}
const SCHEMA_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
// R-G3-1 (neutral-contract.ts): refuse a second live holder, never queue.
// A reservation also excludes concurrent acquisitions before the first await.
const liveFences = new WeakMap<MemoryNeutralKernelPort, NeutralWriterFence | symbol>();

const cachedRead = <T,>(cache: Map<string, Promise<unknown>>, key: string, load: () => Promise<T>): Promise<T> => {
  const found = cache.get(key);
  if (found) return found as Promise<T>;
  const pending = load();
  cache.set(key, pending);
  return pending;
};
// The kernel commits nothing for an operation that applied nothing, so a
// read-only operation is refused at commit with exactly this error. Any
// apply either counts or fails loudly first, so this refusal proves the
// refused run performed zero writes.
const isKernelEmptyTransaction = (error: unknown): boolean =>
  isStorageError(error) && error.code === 'invalid-command' && error.message === 'empty transaction';

export const createMemoryNeutralHandle = (input: CreateMemoryNeutralHandleInput): MemoryNeutralHandleAssembly => {
  if (typeof input?.kernel !== 'object' || input.kernel === null
    || typeof input.kernel.bind !== 'function' || !input.kernel.ownership) {
    throw new StorageUnavailableError('memory neutral handle requires the opened kernel');
  }
  if (typeof input?.driver !== 'object' || input.driver === null || typeof input.driver.transaction !== 'function') {
    throw new MemoryHostDriverRequiredError('memory neutral handle requires the injected host driver');
  }
  if (typeof input?.binding !== 'object' || input.binding === null || !input.binding.memoryGrant) {
    throw new StorageDeniedError('memory neutral handle requires the assembled host binding');
  }
  if (typeof input?.schemaName !== 'string' || !SCHEMA_NAME.test(input.schemaName)) {
    throw new StorageInvalidCommandError('memory neutral handle requires a valid host schema name');
  }
  const { kernel, binding, driver, schemaName } = input;
  const scope: StorageScope = input.scope ?? binding.memoryGrant.scope;
  const units: NeutralAtomicUnit[] = [];
  let fence: NeutralWriterFence | undefined;
  let acquired = false;
  const castGrant = (grant: NeutralScopeGrant): ScopeGrant<unknown> => {
    if (grant.moduleId !== 'engram-memory' || grant.scope.tenantId !== scope.tenantId
      || grant.scope.workspaceId !== scope.workspaceId) {
      throw Object.assign(new Error('grant differs from the bound memory scope'), { code: 'unauthorized' });
    }
    return grant as ScopeGrant<unknown>;
  };
  const guarded = async <T,>(run: () => Promise<T>): Promise<T> => {
    try { return await run(); } catch (error) { return memoryNeutralFailure(error); }
  };
  const handle: NeutralMemoryHandle = {
    moduleId: 'engram-memory', backend: input.backend ?? 'postgres', descriptor: MEMORY_DESCRIPTOR,
    profiles: MEMORY_PINNED_PROFILES.filter((claim) =>
      (MEMORY_DESCRIPTOR.requiredProfiles as readonly string[]).includes(claim.name)),
    acquireFence: (acquire) => {
      const pending = Symbol('acquiring');
      return guarded(async () => {
        if (acquired || liveFences.has(kernel)) {
          throw Object.assign(new Error('a live canonical holder already owns this kernel'), { code: 'fence-conflict' });
        }
        liveFences.set(kernel, pending);
        if (JSON.stringify(acquire.scope) !== JSON.stringify(scope)) {
          throw Object.assign(new Error('foreign acquisition scope'), { code: 'unauthorized' });
        }
        await kernel.bind(castGrant(acquire.grant));
        await driver.transaction({ isolation: 'serializable', readOnly: false, deadlineMs: 5000 }, async (session) => {
          await kernel.ownership!.verify(session);
          await session.execute({ text: `CREATE TABLE IF NOT EXISTS "${schemaName}".host_memory_identity`
            + '(scope text PRIMARY KEY,store_id text UNIQUE NOT NULL)', values: [] });
          await session.execute({ text: `INSERT INTO "${schemaName}".host_memory_identity(scope,store_id)`
            + ' VALUES($1,$2) ON CONFLICT DO NOTHING', values: [JSON.stringify(scope), acquire.store_id] });
          const rows = await session.execute({ text: `SELECT scope,store_id FROM "${schemaName}".host_memory_identity`
            + ' WHERE scope=$1 OR store_id=$2', values: [JSON.stringify(scope), acquire.store_id] });
          if (rows.rows.length !== 1 || rows.rows[0]!['scope'] !== JSON.stringify(scope)
            || rows.rows[0]!['store_id'] !== acquire.store_id) {
            throw Object.assign(new Error('store_id and scope must be bijective'), { code: 'fence-conflict' });
          }
          await kernel.ownership!.verify(session);
        });
        fence = { fenceId: kernel.ownership!.handle.instanceId, epoch: kernel.ownership!.handle.storageEpoch };
        await kernel.provisionFence(binding.memoryGrant, fence);
        liveFences.set(kernel, fence);
        acquired = true;
        return fence;
      }).catch((error) => {
        if (liveFences.get(kernel) === pending) { liveFences.delete(kernel); fence = undefined; }
        throw error;
      });
    },
    checkFence: (grant, supplied) => guarded(async () => {
      await kernel.bind(castGrant(grant));
      if (!fence || supplied.fenceId !== fence.fenceId || supplied.epoch !== fence.epoch) {
        throw Object.assign(new Error('canonical fence differs'), { code: 'fence-lost' });
      }
      // Binding §§9.3–9.6 requires a fresh ownership proof on loss/expiry.
      await driver.transaction({ isolation: 'serializable', readOnly: true, deadlineMs: 5000 },
        (session) => kernel.ownership!.verify(session));
    }),
    releaseFence: (supplied) => guarded(async () => {
      if (fence?.fenceId === supplied.fenceId && fence?.epoch === supplied.epoch) {
        await kernel.ownership!.release(); acquired = false; fence = undefined;
        liveFences.delete(kernel);
      }
    }),
    transact: (options, operation) => guarded(async () => {
      const bound = await kernel.bind(castGrant(options.grant));
      const run = (tx: MemoryKernelTransactionPort): ReturnType<typeof operation> => {
        const moduleTx = createMemoryNeutralTransaction(tx, { units, identity: options.idempotencyKey });
        // Track-lineage guard (§5.3) runs here, pre-kernel: the backends
        // refuse conflicting record rewrites (immutable representation)
        // before validateEffects, so a blind track overwrite must be denied
        // denial-coded before delegation. Structural witness only; mandate
        // signature verification is row 20 (6A-S1b).
        const guardedTx: NeutralModuleTransaction = {
          ...moduleTx,
          // Multi-gets return requested order (absent keys omitted); the
          // backends compact in key order, an implementation detail the
          // neutral layer does not leak to callers.
          readRecords: async (kind, keys) => {
            const rows = await moduleTx.readRecords(kind, keys);
            const byKey = new Map(rows.map((row) => [row.key, row]));
            return [...new Set(keys)].flatMap((key) => {
              const row = byKey.get(key);
              return row ? [row] : [];
            });
          },
          apply: async (unit) => {
            // Kernel records carry `bytes`; the neutral unit carries `value`.
            await assertMemoryTrackOverwrite(unit.records.map((record) => (
              { key: record.key, bytes: record.value, contentHash: record.contentHash })), async (key) => {
              const rows = await moduleTx.readRecords('record', [key]);
              return rows.find((row) => row.key === key)?.contentHash ?? null;
            });
            await moduleTx.apply(unit);
          },
        };
        return operation(guardedTx);
      };
      const record = (tx: MemoryKernelTransactionPort, cache: Map<string, Promise<unknown>>): MemoryKernelTransactionPort => ({
        readAggregate: (key) => cachedRead(cache, `aggregate:${key}`, () => tx.readAggregate(key)),
        readRecords: (keys, limits) =>
          cachedRead(cache, `records:${JSON.stringify([keys, limits])}`, () => tx.readRecords(keys, limits)),
        readChain: (input) => cachedRead(cache, `chain:${JSON.stringify(input)}`, () => tx.readChain(input)),
        findIdempotency: (selector) =>
          cachedRead(cache, `idempotency:${JSON.stringify(selector)}`, () => tx.findIdempotency(selector)),
        apply: (unit) => tx.apply(unit),
      });
      const cache = new Map<string, Promise<unknown>>();
      try {
        const result = await bound.transact(options, (tx) => run(record(tx, cache)));
        return { value: result.value, receipt: result.receipt as NeutralCommitReceipt };
      } catch (error) {
        // Read-only replay: the refused run applied zero units, so replaying
        // the operation (pure reads by proof of refusal) against the recorded
        // reads is safe. A replay that reaches `apply` or reads outside the
        // recording fails closed with the kernel's own refusal.
        if (!isKernelEmptyTransaction(error)) throw error;
        const hit = <T,>(key: string): Promise<T> => {
          const found = cache.get(key);
          if (!found) return Promise.reject(new StorageInvalidCommandError('empty transaction'));
          return found as Promise<T>;
        };
        const replay: MemoryKernelTransactionPort = {
          readAggregate: (key) => hit(`aggregate:${key}`),
          readRecords: (keys, limits) => hit(`records:${JSON.stringify([keys, limits])}`),
          readChain: (input) => hit(`chain:${JSON.stringify(input)}`),
          findIdempotency: (selector) => hit(`idempotency:${JSON.stringify(selector)}`),
          apply: () => Promise.reject(new StorageInvalidCommandError('empty transaction')),
        };
        const value = await run(replay);
        const receipt: unknown = { commitId: `ro-${randomUUID()}`, moduleId: 'engram-memory' };
        return { value, receipt: receipt as NeutralCommitReceipt };
      }
    }),
    readAggregate: (kind, key, grant) => guarded(async () => {
      const bound = await kernel.bind(castGrant(grant));
      const row = await bound.readAggregate(key);
      if (!row) return null;
      const value = translateMemoryAggregateRead(key, row.value);
      return { kind, key, version: String(row.version), value };
    }),
    readCommitResult: (identity, grant) => guarded(async () => {
      if (!fence) throw Object.assign(new Error('canonical fence is absent'), { code: 'fence-lost' });
      const result = await (await kernel.bind(castGrant(grant))).readCommitResult(identity, fence);
      return result === null ? null : requireMemoryUtf8(result);
    }),
    query: (name, encoded, grant) => guarded(async () => {
      const queryInput = JSON.parse(encoded.data) as { limit?: number; max_candidates?: number };
      const bound = await kernel.bind(castGrant(grant));
      const page = await bound.query(name, queryInput, { limit: queryInput.limit ?? queryInput.max_candidates ?? 2000 });
      return neutralQueryResult(name, page.records);
    }),
  };
  Object.freeze(handle);
  return Object.freeze({ handle, getFence: () => fence, units });
};
