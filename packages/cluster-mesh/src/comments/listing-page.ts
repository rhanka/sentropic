import { quotePgIdentifier, type PgQueryContext } from '../storage/postgres/protocol.js';
import { decodePgText } from '../storage/postgres/codec.js';

type Coverage = Pick<PgQueryContext, 'session' | 'layout' | 'currentRoot'>;

// Match the original per-chain seen set. A repeated ancestor or a 129th node
// denies the chain. Coverage has one immutable parent per node (linkPgCoverage).
// An invalid parent list contributes a NULL node, also denied by the count check.
// Even for a retained query cursor, barriers belong to the current root.
export const availableChains = async (context: Coverage, chains: readonly string[]) => {
  if (!chains.length) return new Set<string>();
  const data = quotePgIdentifier(context.layout.dataSchema);
  const result = await context.session.execute({
    text: `WITH RECURSIVE coverage(chain, node, depth) AS (
      SELECT id, id, 1 FROM unnest($2::text[]) AS ids(id)
      UNION ALL
      SELECT c.chain, CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END, c.depth + 1
      FROM coverage c CROSS JOIN LATERAL (SELECT convert_from(
        ${data}.map_get($1::bigint, '["parents",' || to_json(c.node)::text || ']'), 'UTF8')::jsonb AS parents OFFSET 0) p
      WHERE c.depth <= 128 AND jsonb_array_length(parents) > 0
    )
    SELECT chain FROM coverage GROUP BY chain
    HAVING count(*) <= 128 AND count(*) = count(DISTINCT node)
      AND bool_and(${data}.map_get($1::bigint, '["barrier",' || to_json(node)::text || ']') IS NULL
        AND ${data}.map_get($1::bigint, '["disposed",' || to_json(node)::text || ']') IS NULL)`,
    values: [context.currentRoot, chains],
  });
  return new Set(result.rows.map((row) => decodePgText(row.chain)));
};

// Count exactly the JSON envelope used for continuation, encoding each entry once.
export const pageBudget = (maxBytes: number) => {
  let used = Buffer.byteLength('{"records":[],"nextCursor":}');
  return (entry: unknown, cursor: string, count: number) => {
    used += Buffer.byteLength(JSON.stringify(entry)) + (count ? 1 : 0);
    return used + Buffer.byteLength(JSON.stringify(cursor)) <= maxBytes;
  };
};
