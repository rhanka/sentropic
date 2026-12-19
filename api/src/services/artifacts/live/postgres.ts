import type { Pool, PoolClient } from 'pg';
import type { FinalizeTxClient } from '@sentropic/artifacts/server/commit-contract';
import { lockLiveArtifact, type StoredPublicationReceipt } from '@sentropic/artifacts/server/publication-live';
import { artifactReadClient } from '../authorization';
import type { LiveStore } from './ports';
import type { LiveKey, LiveState } from './records';
import type { BuildJobRecord, LocalBuildJob, RecordStore } from './build-jobs';
import type { RemoteRows } from './remote-live';

const namespace = 'artifact-live-runtime/v1';
const jobNamespace = 'artifact-build-jobs/v1';
const localJobNamespace = 'artifact-local-build-jobs/v1';
/** Publication receipts of every origin, keyed by (scope, `git_release_index.receipt_id`). */
const receiptNamespace = 'artifact-host-receipts/v1';
const remoteNamespace = 'artifact-live-remote/v1';
const rowKey = (key: LiveKey) => JSON.stringify([key.storageScopeId, key.artifactId]);
const SELECT = 'SELECT value FROM control.artifact_host_kv WHERE storage_scope_id=$1 AND key=$2';

async function readRow<T>(pool: Pool, space: string, key: string) {
  const { rows } = await pool.query<{ value: string }>(SELECT, [space, key]);
  return rows[0] ? JSON.parse(rows[0].value) as T : undefined;
}
/** One serialized read-modify-write of a host KV row: advisory lock, row lock, upsert, all in one transaction. */
async function lockedRow<V, T>(pool: Pool, space: string, key: string,
  work: (value: V | undefined, client: PoolClient) => Promise<{ value: V | undefined; result: T }>) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [space + key]);
    const { rows } = await client.query<{ value: string }>(`${SELECT} FOR UPDATE`, [space, key]);
    const { value, result } = await work(rows[0] ? JSON.parse(rows[0].value) as V : undefined, client);
    if (value !== undefined) {
      await client.query(`INSERT INTO control.artifact_host_kv (storage_scope_id, key, value) VALUES ($1,$2,$3)
        ON CONFLICT (storage_scope_id,key) DO UPDATE SET value=EXCLUDED.value`, [space, key, JSON.stringify(value)]);
    }
    await client.query('COMMIT');
    return result;
  } catch (error) { await client.query('ROLLBACK'); throw error; }
  finally { client.release(); }
}
/** Uses the existing host KV migration, not publication blobs or release profile metadata. */
export function createPostgresLiveStore(pool: Pool): LiveStore {
  return {
    read: key => readRow<LiveState>(pool, namespace, rowKey(key)),
    async active() {
      const { rows } = await pool.query<{ key: string; value: string }>(
        'SELECT key, value FROM control.artifact_host_kv WHERE storage_scope_id=$1', [namespace]);
      return rows.flatMap(row => {
        const { runtime } = JSON.parse(row.value) as LiveState;
        const [storageScopeId, artifactId] = JSON.parse(row.key) as [string, string];
        return runtime.phase === 'DORMANT' ? [] : [{ key: { storageScopeId, artifactId }, ownerId: runtime.ownerId, phase: runtime.phase }];
      });
    },
    transaction<T>(key: LiveKey, work: Parameters<LiveStore['transaction']>[1]) {
      return lockedRow<LiveState, T>(pool, namespace, rowKey(key), async (state, client) => {
        const unit = { state, save(next: LiveState) { unit.state = next; }, client };
        if (unit.state) unit.state.runtime.rowVersion++;
        const result = await work(unit) as T;
        return { value: unit.state, result };
      });
    },
  };
}
/** The builder job ledger of the host build API, in the same host KV. */
export function createPostgresBuildJobStore(pool: Pool): RecordStore {
  return {
    read: id => readRow<BuildJobRecord>(pool, jobNamespace, id),
    update: (id, change) => lockedRow(pool, jobNamespace, id, async (current: BuildJobRecord | undefined) => {
      const { next, result } = change(current);
      return { value: next, result };
    }),
  };
}
const recoveryNamespace = 'artifact-local-recovery/v1';
/** Rows of one recovery scan handled per pass. */
export const RECOVERY_PAGE = 64;
/**
 * One fair page of a recovery scan: the rows after the last page, then the first ones again. `source` selects the rows with a
 * unique text `cursor_key`; its own parameters start at $3. The cursor is durable and moves before the page is handled, so rows
 * that never settle, a crash, a restart or an overlapping pass cannot keep the later rows from being reached: n rows are all
 * visited within ceil(n / limit) passes.
 */
export function recoveryPage<R extends { cursor_key: string }>(pool: Pool, scan: string, source: string, params: readonly unknown[] = [],
  limit = RECOVERY_PAGE): Promise<R[]> {
  return lockedRow<string, R[]>(pool, recoveryNamespace, scan, async (after, client) => {
    const { rows } = await client.query<R>(`SELECT * FROM (${source}) scan ORDER BY (cursor_key COLLATE "C" > $1) DESC, cursor_key COLLATE "C" LIMIT $2`,
      [after ?? '', limit, ...params]);
    return { value: rows.at(-1)?.cursor_key, result: rows };
  });
}
/**
 * The connections of every unit that takes an artifact's live lock: drafts, build transitions and publications. Together they
 * leave one connection of the pool free, so a host port that reads this database under such a lock (the forge lease and its
 * credential envelope) always makes progress. The units themselves never take a second connection.
 */
export function lockedUnitPool(pool: Pool): Pool {
  const slots = Math.max(1, (pool.options?.max ?? 10) - 1);
  const waiting: Array<() => void> = [];
  let held = 0;
  const free = () => { const next = waiting.shift(); if (next) next(); else held--; };
  async function connect(): Promise<PoolClient> {
    if (held < slots) held++; else await new Promise<void>(resolve => { waiting.push(resolve); });
    try {
      const client = await pool.connect();
      const release = client.release.bind(client);
      client.release = (error?: Error | boolean) => { client.release = release; free(); release(error); };
      return client;
    } catch (error) { free(); throw error; }
  }
  return { connect, query: pool.query.bind(pool) } as unknown as Pool;
}
/** CMF-3R local build jobs and the publication receipt ledger. Job transitions hold the artifact's live lock, which every
 * draft, commit and publication of that artifact takes first; the receipt is written only by the publication unit. */
export interface LocalBuildStore {
  read(jobId: string): Promise<LocalBuildJob | undefined>;
  /** One fair page (`recoveryPage`) of the jobs that still wait for an attempt, a completion or a finalization. */
  open(limit?: number): Promise<LocalBuildJob[]>;
  receipt(storageScopeId: string, receiptId: string): Promise<StoredPublicationReceipt | undefined>;
  transaction<T>(key: LiveKey, work: (client: FinalizeTxClient) => Promise<T>): Promise<T>;
  job(client: FinalizeTxClient, jobId: string): Promise<LocalBuildJob | undefined>;
  save(client: FinalizeTxClient, job: LocalBuildJob): Promise<void>;
  saveReceipt(client: FinalizeTxClient, stored: StoredPublicationReceipt): Promise<void>;
}
const receiptKey = (storageScopeId: string, receiptId: string) => JSON.stringify([storageScopeId, receiptId]);
export function createPostgresLocalBuilds(pool: Pool, units: Pool): LocalBuildStore {
  return {
    read: jobId => readRow<LocalBuildJob>(pool, localJobNamespace, jobId),
    async open(limit) {
      const rows = await recoveryPage<{ cursor_key: string; value: string }>(pool, 'builds', `SELECT key AS cursor_key, value
        FROM control.artifact_host_kv WHERE storage_scope_id=$3 AND value::jsonb->>'state' IN ('build_pending','building')`, [localJobNamespace], limit);
      return rows.map(row => JSON.parse(row.value) as LocalBuildJob);
    },
    receipt: (storageScopeId, receiptId) => readRow<StoredPublicationReceipt>(pool, receiptNamespace, receiptKey(storageScopeId, receiptId)),
    async transaction(key, work) {
      const client = await units.connect();
      try {
        await client.query('BEGIN');
        const unit = artifactReadClient(client);
        await lockLiveArtifact(unit, key.storageScopeId, key.artifactId);
        const result = await work(unit);
        await client.query('COMMIT');
        return result;
      } catch (error) { await client.query('ROLLBACK').catch(() => undefined); throw error; }
      finally { client.release(); }
    },
    async job(client, jobId) {
      const { rows } = await client.query<{ value: string }>(`${SELECT} FOR UPDATE`, [localJobNamespace, jobId]);
      return rows[0] && JSON.parse(rows[0].value) as LocalBuildJob;
    },
    async save(client, job) {
      await client.query(`INSERT INTO control.artifact_host_kv (storage_scope_id, key, value) VALUES ($1,$2,$3)
        ON CONFLICT (storage_scope_id,key) DO UPDATE SET value=EXCLUDED.value`, [localJobNamespace, job.jobId, JSON.stringify(job)]);
    },
    async saveReceipt(client, stored) {
      const { receipt } = stored;
      await client.query('INSERT INTO control.artifact_host_kv (storage_scope_id, key, value) VALUES ($1,$2,$3)', [receiptNamespace,
        receiptKey(receipt.scopeId, 'receiptId' in receipt ? receipt.receiptId : receipt.nonce), JSON.stringify(stored)]);
    },
  };
}
/** The remote host live state (package fences, session invitation state, staged draft pages), in the same host KV. */
export function createPostgresRemoteLiveRows(pool: Pool): RemoteRows {
  return {
    read: key => readRow(pool, remoteNamespace, key),
    update: (key, change) => lockedRow(pool, remoteNamespace, key, async current => {
      const { next, result } = change(current as never);
      return { value: next, result };
    }),
  };
}
