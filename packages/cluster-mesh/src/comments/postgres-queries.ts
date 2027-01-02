import { isResourceRef } from '@sentropic/comments';
import type { CanonicalReadSelection } from '@sentropic/comments';
import { StorageCapacityExceededError } from '../storage/errors.js';
import { quotePgIdentifier, type PgQueryContext, type PgRegisteredQuery } from '../storage/postgres/protocol.js';
import { decodePgJson, decodePgText } from '../storage/postgres/codec.js';
import { executeOrderedPgRead, PgReadBatch } from '../storage/postgres/read-batch.js';
import { pgMapKey } from '../storage/postgres/roots.js';
import { chainIdentity, commentsResourceKey, invalid, sameScope } from './storage-schema.js';
import { availableChains, pageBudget } from './listing-page.js';
export const COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES = 1048576;
export const commentsPgQuery =
  (name: 'by-resource' | 'by-thread' | 'scope-chain-index' | 'retained-headers'): PgRegisteredQuery =>
  async (supplied, context) => {
    const input = supplied as { resource?: unknown; selection?: CanonicalReadSelection; threadId?: unknown };
    let resource: string | null = null;
    let selection: string | null = null;
    let thread: string | null = null;
    if (name === 'by-resource') {
      if (!isResourceRef(input?.resource) || !sameScope(input.resource.scope, context.grant.scope))
        return invalid('resource query scope mismatch');
      resource = commentsResourceKey(input.resource);
    }
    if (name === 'by-thread') {
      if (typeof input?.threadId !== 'string' || !input.threadId || input.threadId.length > 4096 || input.threadId.includes('\0'))
        return invalid('invalid thread query');
      thread = input.threadId;
    }
    if (name === 'retained-headers') selection = chainIdentity(input?.selection as CanonicalReadSelection).key;
    if (context.cursor !== null && typeof context.cursor !== 'string')
      return invalid('invalid comments query continuation');
    const data = quotePgIdentifier(context.layout.dataSchema);
    const projection = quotePgIdentifier(
      context.layout.projectionSchemas.comments ?? invalid('comments projection schema is required'),
    );
    const scope = JSON.stringify(['comments', context.grant.scope.tenantId, context.grant.scope.workspaceId]);
    // Drive resource reads from (scope, resource, chain, hash). Check each candidate
    // against the captured root before LIMIT, including after edits and staged imports.
    const source = resource === null ? `${projection}.comments_chains` : `${projection}.comments_resources`;
    const result = await executeOrderedPgRead(context.session, 'chain_key COLLATE "C"', {
      text: `SELECT c.chain_key, h.selection::text, h.links::text, m.metadata::text
        FROM ${source} c
        CROSS JOIN LATERAL (SELECT convert_from(
          ${data}.map_get($1::bigint, '["chain",'||to_json(c.chain_key)::text||']'), 'UTF8')::jsonb AS metadata OFFSET 0) m
        JOIN ${projection}.comments_headers h ON h.scope_key=c.scope_key AND h.chain_key=c.chain_key AND h.hash=m.metadata->>'head'
        WHERE c.scope_key=$2 AND ($3::text IS NULL OR c.chain_key>$3 COLLATE "C")
          AND ${resource === null ? '($4::text IS NULL OR c.chain_key=$4)' : 'c.resource_key=$4 AND c.hash=h.hash'}
          AND ($5::text IS NULL OR h.links->>'threadId'=$5)
        ORDER BY c.chain_key COLLATE "C" LIMIT $6`,
      values: [context.root, scope, context.cursor as string | null, resource ?? selection, thread, context.limit + 1],
    });
    const rows = result.rows.slice(0, context.limit);
    if (context.session instanceof PgReadBatch) {
      for (const row of rows) {
        context.session.remember({
          text: `SELECT ${data}.map_get($1::bigint, $2) AS value`,
          values: [context.root, pgMapKey('chain', decodePgText(row.chain_key))],
        }, { rows: [{ value: Buffer.from(decodePgText(row.metadata)) }] });
      }
    }
    const available = await availableChains(context, rows.map((row) => decodePgText(row.chain_key)));
    const fits = pageBudget(context.maxEncodedBytes);
    const records: unknown[] = [];
    let last: string | null = null;
    for (const row of rows) {
      const chainId = decodePgText(row.chain_key);
      const metadata = decodePgJson<{ head: string; count: number; allocation: string }>(decodePgText(row.metadata));
      const header = {
        selection: decodePgJson(decodePgText(row.selection)),
        chainId,
        headHash: metadata.head,
        terminalSequence: metadata.count,
        allocation: metadata.allocation,
        links: decodePgJson(decodePgText(row.links)),
        availability: available.has(chainId) ? 'available' : 'inaccessible',
      };
      if (!fits(header, chainId, records.length)) {
        if (!records.length) throw new StorageCapacityExceededError('a retained header exceeds the query page budget');
        return { records, nextCursor: last };
      }
      records.push(header);
      last = chainId;
    }
    return { records, nextCursor: result.rows.length > context.limit ? last : null };
  };
