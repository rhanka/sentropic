import type { CanonicalReadSelection } from '@sentropic/comments';
import { quotePgIdentifier, type PgProjectionContext } from '../storage/postgres/protocol.js';
import { decodePgBoolean, decodePgJson, decodePgText } from '../storage/postgres/codec.js';
import { StorageCapacityExceededError } from '../storage/errors.js';
import { executeOrderedPgRead, PgReadBatch } from '../storage/postgres/read-batch.js';
import { availableChains, pageBudget } from './listing-page.js';
import { COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES } from './postgres-queries.js';
import { invalid } from './storage-schema.js';
export interface ThreadOrderEntry {
  readonly chainId: string;
  readonly commentId: string;
  readonly createdAt: number;
  readonly author: string;
  readonly editedAt: number | null;
  readonly selection: CanonicalReadSelection;
  readonly headHash: string;
  readonly terminalSequence: number;
  readonly availability: string;
  readonly retainedRef?: string;
}
/** Minimal context listThreadOrder needs: layout, grant, session, root. PgInstalledContext satisfies this. */
export type ThreadOrderContext = Pick<PgProjectionContext, 'layout' | 'grant' | 'session' | 'root'>;
// Shared 1 MiB page budget (postgres-queries.ts COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES).
const encodeCursor = (createdAt: number, commentId: string): string =>
  Buffer.from(JSON.stringify({ v: 1, createdAt, commentId }), 'utf8').toString('base64url');
const decodeCursor = (cursor: string): { createdAt: number; commentId: string } => {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const v = JSON.parse(raw) as { v?: unknown; createdAt?: unknown; commentId?: unknown };
    if (v.v !== 1 || typeof v.createdAt !== 'number' || !Number.isSafeInteger(v.createdAt) || v.createdAt < 0 ||
      typeof v.commentId !== 'string' || !v.commentId || v.commentId.length > 4096 || v.commentId.includes('\0')) throw new Error();
    return { createdAt: v.createdAt, commentId: v.commentId };
  } catch {
    return invalid('invalid comments query continuation');
  }
};
export const listThreadOrder = async (
  context: ThreadOrderContext,
  threadId: string,
  limit: number,
  cursor: string | null,
): Promise<{ entries: readonly ThreadOrderEntry[]; nextCursor: string | null }> => {
  if (typeof threadId !== 'string' || !threadId || threadId.length > 4096 || threadId.includes('\0')) return invalid('invalid thread query');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) return invalid('invalid comments listing page bounds');
  if (cursor !== null && typeof cursor !== 'string') return invalid('invalid comments query continuation');
  const decoded = cursor ? decodeCursor(cursor) : null;
  const data = quotePgIdentifier(context.layout.dataSchema);
  const projection = quotePgIdentifier(context.layout.projectionSchemas.comments ?? invalid('comments projection schema is required'));
  const scope = JSON.stringify(['comments', context.grant.scope.tenantId, context.grant.scope.workspaceId]);
  const batch = context.session instanceof PgReadBatch;
  // Start with the indexed thread, consult the captured root once per chain, then
  // use primary-key lookups. Only genesis determines order. Fetch an edit's
  // timestamp after paging, and keep slots for erased genesis or head payloads.
  const result = await executeOrderedPgRead(context.session, 'created_at::bigint, comment_id COLLATE "C"', {
    text: `WITH heads AS MATERIALIZED (
      SELECT c.chain_key, convert_from(${data}.map_get($1::bigint,
        '["chain",'||to_json(c.chain_key)::text||']'), 'UTF8')::jsonb AS metadata
      FROM (SELECT DISTINCT chain_key FROM ${projection}.comments_headers
        WHERE scope_key=$2 AND links->>'threadId'=$3) c
    ), first_versions AS MATERIALIZED (
      SELECT m.chain_key, h.selection::text, m.metadata, h.selection->>'commentId' AS comment_id,
        g.registration->>'principal' AS author,
        COALESCE((g.registration->>'registeredAt')::bigint, 0) AS created_at, g.has_genesis IS TRUE AS has_genesis${batch ? ', g.retained_ref AS genesis_ref' : ''}
      FROM heads m CROSS JOIN LATERAL (
        SELECT selection, links FROM ${projection}.comments_headers
        WHERE scope_key=$2 AND chain_key=m.chain_key AND hash=m.metadata->>'head' LIMIT 1
      ) h
      LEFT JOIN LATERAL (
        SELECT convert_from(p.bytes,'UTF8')::jsonb->'provenance'->'registration' AS registration,
          p.bytes IS NOT NULL AS has_genesis
        ${batch ? `, r.ref::text AS retained_ref
        FROM (SELECT convert_from(${data}.map_get($1::bigint, '["chain-record",'||
            to_json('["'||m.chain_key||'","0000000000000000"]')||']'), 'UTF8')::jsonb AS ref OFFSET 0) r
        JOIN ${data}.payloads p ON p.scope_key=$2 AND NOT p.erased AND p.id=r.ref->>'payload'
        ` : `FROM ${data}.payloads p WHERE p.scope_key=$2 AND NOT p.erased AND p.id=(
          convert_from(${data}.map_get($1::bigint, '["chain-record",'||
            to_json('["'||m.chain_key||'","0000000000000000"]')||']'), 'UTF8')::jsonb->>'payload')
        `}
        LIMIT 1
      ) g ON true WHERE h.links->>'threadId'=$3
    ), page AS (
      SELECT * FROM first_versions
      WHERE $4::bigint IS NULL OR (created_at, comment_id COLLATE "C") > ($4, $5::text COLLATE "C")
      ORDER BY created_at, comment_id COLLATE "C" LIMIT $6
    )
    SELECT o.chain_key, o.selection, o.metadata::text, o.comment_id, o.author, o.created_at::text, o.has_genesis,
      CASE WHEN (o.metadata->>'count')::bigint = 1 THEN o.has_genesis ELSE p.bytes IS NOT NULL END AS has_head,
      ${batch ? "CASE WHEN (o.metadata->>'count')::bigint = 1 THEN o.genesis_ref ELSE p.retained_ref END AS retained_ref," : ""}
      (convert_from(p.bytes,'UTF8')::jsonb->'provenance'->'registration'->>'registeredAt') AS edited_at
    FROM page o LEFT JOIN LATERAL (
      ${batch ? `SELECT p.bytes, r.ref::text AS retained_ref
      FROM (SELECT convert_from(${data}.map_get($1::bigint,
          '["chain-record",'||to_json('["'||o.chain_key||'","'||lpad(((o.metadata->>'count')::bigint-1)::text,16,'0')||
          '"]')||']'), 'UTF8')::jsonb AS ref
        WHERE (o.metadata->>'count')::bigint > 1 OFFSET 0) r
      JOIN ${data}.payloads p ON p.scope_key=$2 AND NOT p.erased AND p.id=r.ref->>'payload' LIMIT 1
      ` : `SELECT bytes FROM ${data}.payloads WHERE (o.metadata->>'count')::bigint > 1
        AND scope_key=$2 AND NOT erased AND id=(convert_from(${data}.map_get($1::bigint,
          '["chain-record",'||to_json('["'||o.chain_key||'","'||lpad(((o.metadata->>'count')::bigint-1)::text,16,'0')||
          '"]')||']'), 'UTF8')::jsonb->>'payload') LIMIT 1
      `}
    ) p ON true
    ORDER BY o.created_at, o.comment_id COLLATE "C"`,
    values: [context.root, scope, threadId, decoded ? decoded.createdAt : null, decoded ? decoded.commentId : null, limit + 1],
  });
  const rows = result.rows.slice(0, limit);
  const available = await availableChains({ ...context, currentRoot: context.root }, rows.map((row) => decodePgText(row.chain_key)));
  const fits = pageBudget(COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES);
  const entries: ThreadOrderEntry[] = [];
  let last: ThreadOrderEntry | null = null;
  for (const row of rows) {
    const chainId = decodePgText(row.chain_key);
    const commentId = decodePgText(row.comment_id);
    const author = row.author === null || row.author === undefined ? '' : decodePgText(row.author);
    const createdAt = row.created_at === null || row.created_at === undefined ? 0 : Number(decodePgText(row.created_at));
    const editedRaw = row.edited_at;
    const editedAt = editedRaw === null || editedRaw === undefined ? null : Number(decodePgText(editedRaw));
    const selection = decodePgJson<CanonicalReadSelection>(decodePgText(row.selection));
    const metadata = decodePgJson<{ head: string; count: number; allocation: string }>(decodePgText(row.metadata));
    const hasGenesis = decodePgBoolean(row.has_genesis);
    const hasHead = decodePgBoolean(row.has_head);
    const availability = hasGenesis && hasHead && available.has(chainId) ? 'available' : 'inaccessible';
    const entry = { chainId, commentId, createdAt, author, editedAt, selection, headHash: metadata.head, availability };
    const candidateCursor = encodeCursor(createdAt, commentId);
    // terminalSequence is internal. Charge the original entry and cursor to the wire budget.
    if (!fits(entry, candidateCursor, entries.length)) {
      if (!entries.length) throw new StorageCapacityExceededError('a retained header exceeds the query page budget');
      return { entries, nextCursor: encodeCursor(last!.createdAt, last!.commentId) };
    }
    last = { ...entry, terminalSequence: metadata.count,
      ...(batch && row.retained_ref !== null
        ? { retainedRef: decodePgText(row.retained_ref) } : {}),
    };
    entries.push(last);
  }
  return {
    entries,
    nextCursor: result.rows.length > limit && last ? encodeCursor(last.createdAt, last.commentId) : null,
  };
};
