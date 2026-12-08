import type { CanonicalReadSelection } from '@sentropic/comments';
import { quotePgIdentifier, type PgProjectionContext } from '../storage/postgres/protocol.js';
import { decodePgBoolean, decodePgJson, decodePgText } from '../storage/postgres/codec.js';
import { StorageCapacityExceededError } from '../storage/errors.js';
import { available, COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES } from './postgres-queries.js';
import { invalid } from './storage-schema.js';
export interface ThreadOrderEntry {
  readonly chainId: string;
  readonly commentId: string;
  readonly createdAt: number;
  readonly author: string;
  readonly editedAt: number | null;
  readonly selection: CanonicalReadSelection;
  readonly headHash: string;
  readonly availability: string;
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
  // Genesis seq 0 / head seq count-1 are storage guarantees (effects.ts chainRecordKey, installed.ts,
  // readers.ts). Erased payloads (bytes NULL, erased=true) keep their listing slot via LEFT JOIN:
  // the original by-thread listing read headers only, so such chains occupied a page slot. A missing
  // canonical payload marks the entry inaccessible so readListedChains skips the record deterministically.
  const result = await context.session.execute({
    text: `SELECT c.chain_key, h.selection::text, h.hash, m.metadata::text,
      (g.genesis_json->'provenance'->'registration'->>'principal') AS author,
      ((g.genesis_json->'provenance'->'registration'->>'registeredAt')::bigint)::text AS created_at,
      CASE WHEN (m.metadata->>'count')::int > 1 AND hj.head_json IS NOT NULL THEN ((hj.head_json->'provenance'->'registration'->>'registeredAt')::bigint)::text ELSE NULL END AS edited_at,
      (h.selection->>'commentId') AS comment_id,
      (g.genesis_json IS NOT NULL) AS has_genesis,
      (hj.head_json IS NOT NULL) AS has_head
      FROM ${projection}.comments_chains c
      CROSS JOIN LATERAL (SELECT convert_from(${data}.map_get($1::bigint, '["chain",'||to_json(c.chain_key)::text||']'), 'UTF8')::jsonb AS metadata) m
      JOIN ${projection}.comments_headers h ON h.scope_key=c.scope_key AND h.chain_key=c.chain_key AND h.hash=m.metadata->>'head'
      LEFT JOIN LATERAL (SELECT convert_from(p.bytes, 'UTF8')::jsonb AS genesis_json FROM ${data}.payloads p WHERE p.scope_key=$2 AND NOT p.erased
        AND p.id=(convert_from(${data}.map_get($1::bigint, '["chain-record",'||to_json('["'||c.chain_key||'","0000000000000000"]')||']'), 'UTF8')::jsonb->>'payload')) g ON true
      LEFT JOIN LATERAL (SELECT convert_from(p.bytes, 'UTF8')::jsonb AS head_json FROM ${data}.payloads p WHERE p.scope_key=$2 AND NOT p.erased
        AND p.id=(convert_from(${data}.map_get($1::bigint, '["chain-record",'||to_json('["'||c.chain_key||'","'||lpad(((m.metadata->>'count')::bigint-1)::text,16,'0')||'"]')||']'), 'UTF8')::jsonb->>'payload')) hj ON true
      WHERE c.scope_key=$2 AND h.links->>'threadId'=$3
      AND ($4::bigint IS NULL OR (COALESCE((g.genesis_json->'provenance'->'registration'->>'registeredAt')::bigint, 0) > $4::bigint OR (COALESCE((g.genesis_json->'provenance'->'registration'->>'registeredAt')::bigint, 0) = $4::bigint AND (h.selection->>'commentId') COLLATE "C" > $5::text COLLATE "C")))
      ORDER BY COALESCE((g.genesis_json->'provenance'->'registration'->>'registeredAt')::bigint, 0) ASC, (h.selection->>'commentId') COLLATE "C" ASC LIMIT $6`,
    values: [context.root, scope, threadId, decoded ? decoded.createdAt : null, decoded ? decoded.commentId : null, limit + 1],
  });
  const entries: ThreadOrderEntry[] = [];
  let last: ThreadOrderEntry | null = null;
  for (const row of result.rows.slice(0, limit)) {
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
    // Never filter here: inaccessible chains keep their listing slot and readListedChains skips them.
    // Safer than the original by-thread path: an erased genesis/head without a barrier would have
    // thrown unavailable from readPayload via context.head; here it is skipped deterministically.
    const barrierAvailable = await available({ ...context, currentRoot: context.root }, chainId);
    const availability = hasGenesis && hasHead ? (barrierAvailable ? 'available' : 'inaccessible') : 'inaccessible';
    const entry: ThreadOrderEntry = { chainId, commentId, createdAt, author, editedAt, selection, headHash: metadata.head, availability };
    const candidateCursor = encodeCursor(createdAt, commentId);
    // Measured shape mirrors the original { records, nextCursor }: entries + base64url cursor.
    if (Buffer.byteLength(JSON.stringify({ records: [...entries, entry], nextCursor: candidateCursor }), 'utf8') > COMMENTS_QUERY_PAGE_MAX_ENCODED_BYTES) {
      if (!entries.length) throw new StorageCapacityExceededError('a retained header exceeds the query page budget');
      return { entries, nextCursor: encodeCursor(last!.createdAt, last!.commentId) };
    }
    entries.push(entry);
    last = entry;
  }
  return {
    entries,
    nextCursor: result.rows.length > limit && last ? encodeCursor(last.createdAt, last.commentId) : null,
  };
};
