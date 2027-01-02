import type { CanonicalReadSelection, ResourceRef } from '@sentropic/comments';
import { StorageInvalidCommandError } from '../storage/errors.js';
import { PostgresStorageError } from '../storage/postgres/errors.js';
import { decodePgJson, decodePgText, decodePgUtf8 } from '../storage/postgres/codec.js';
import { chainRecordKey } from '../storage/postgres/effects.js';
import { quotePgIdentifier, type PgProjectionContext } from '../storage/postgres/protocol.js';
import { pgMapKey } from '../storage/postgres/roots.js';
import { executeOrderedPgRead, PgReadBatch } from '../storage/postgres/read-batch.js';
import { readProjectedAuthorityTargets } from './authority-projection.js';
import { commentsControlAddress } from './import-control.js';
import { chainIdentity, decodeRecord, invalid } from './storage-schema.js';

interface Head {
  readonly chainId: string;
  readonly headHash: string;
  readonly terminalSequence: number;
  readonly retainedRef?: string;
}

export interface ListedHeader extends Head {
  readonly selection: CanonicalReadSelection;
  readonly availability: string;
}

export const listedTargets = async (context: PgProjectionContext, headers: readonly ListedHeader[]) => {
  const targets = new Map<string, readonly ResourceRef[]>();
  if (!headers.length) return targets;
  const { schema, scope } = commentsControlAddress(context);
  const keys = headers.map(({ chainId, selection }) => {
    if (chainIdentity(selection).key !== chainId) return invalid('projection chain identity mismatch');
    return chainId;
  });
  if (context.session instanceof PgReadBatch) {
    await Promise.all(headers.map(async ({ chainId, headHash }) => {
      targets.set(chainId, await readProjectedAuthorityTargets(context, chainId, headHash));
    }));
    return targets;
  }
  const result = await context.session.execute({
    text: `SELECT h.chain_key, a.targets FROM unnest($2::text[], $3::text[]) AS h(chain_key, hash)
      CROSS JOIN LATERAL (
        SELECT targets FROM ${schema}.comments_authority
        WHERE scope_key=$1 AND chain_key=h.chain_key AND hash=h.hash LIMIT 1
      ) a`,
    values: [scope, keys, headers.map((h) => h.headHash)],
  });
  for (const row of result.rows)
    targets.set(decodePgText(row.chain_key), decodePgJson<readonly ResourceRef[]>(decodePgUtf8(row.targets)));
  return targets;
};

// Equivalent to context.head for metadata already read at this root. Keep the
// membership hash check and distinguish a missing reference from erased bytes.
export const listedHeads = async (context: PgProjectionContext, heads: readonly Head[]) => {
  if (!heads.length) return [];
  const data = quotePgIdentifier(context.layout.dataSchema);
  const { scope } = commentsControlAddress(context);
  const keys = heads.map((h) => pgMapKey('chain-record', chainRecordKey(h.chainId, h.terminalSequence - 1)));
  const retained = heads.map((head) => head.retainedRef ?? null);
  const useRetained = retained.some((ref) => ref !== null);
  const result = await executeOrderedPgRead(context.session, 'ord', {
    text: `WITH refs AS MATERIALIZED (
        SELECT ord, ${useRetained ? 'COALESCE(retained::jsonb, ' : ''}convert_from(${data}.map_get($1::bigint, key), 'UTF8')::jsonb${useRetained ? ')' : ''} AS ref
        FROM unnest($2::text[]${useRetained ? ', $4::text[]' : ''}) WITH ORDINALITY AS keys(key, ${useRetained ? 'retained, ' : ''}ord)
      )
      SELECT ord, ref->>'hash' AS hash, p.bytes FROM refs
      LEFT JOIN LATERAL (
        SELECT bytes FROM ${data}.payloads WHERE scope_key=$3 AND id=ref->>'payload' AND NOT erased LIMIT 1
      ) p ON true
      ORDER BY ord`,
    values: [context.root, keys, scope, ...(useRetained ? [retained] : [])],
  });
  return heads.map((head, i) => {
    const row = result.rows[i];
    if (!row || row.hash !== head.headHash)
      throw new StorageInvalidCommandError('retained canonical head is incomplete');
    if (row.bytes === null) throw new PostgresStorageError('unavailable');
    return decodeRecord(decodePgUtf8(row.bytes), head.headHash);
  });
};
