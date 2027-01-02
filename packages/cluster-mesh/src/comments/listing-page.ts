import { quotePgIdentifier, type PgQueryContext } from '../storage/postgres/protocol.js';
import { decodePgText } from '../storage/postgres/codec.js';

type Coverage = Pick<PgQueryContext, 'session' | 'layout' | 'currentRoot'>;

// Discover each node once, even when several chains share an ancestor.
// Then walk from unblocked roots towards their children. Cycles and invalid
// parent lists have no path to such a root, and depth is counted per chain.
// All map lookups use the current root, including for retained cursors.
export const availableChains = async (context: Coverage, chains: readonly string[]) => {
  if (!chains.length) return new Set<string>();
  const data = quotePgIdentifier(context.layout.dataSchema);
  const result = await context.session.execute({
    text: `WITH RECURSIVE seeds AS (
      SELECT DISTINCT id FROM unnest($2::text[]) AS ids(id)
    ), coverage(pending, seen, edges, depth) AS (
      SELECT ids, ids, '{}'::jsonb, 0 FROM (SELECT array_agg(id) AS ids FROM seeds) s
      UNION ALL
      SELECT next.ids, c.seen || next.ids, next.edges, c.depth + 1
      FROM coverage c CROSS JOIN LATERAL (
        SELECT coalesce(array_agg(DISTINCT parent) FILTER (
          WHERE parent IS NOT NULL AND NOT (parent = ANY(c.seen))), '{}'::text[]) AS ids,
          jsonb_object_agg(node, parents) AS edges
        FROM unnest(c.pending) AS nodes(node)
        CROSS JOIN LATERAL (SELECT coalesce(convert_from(${data}.map_get($1::bigint,
          '["parents",' || to_json(node)::text || ']'), 'UTF8')::jsonb, '[]'::jsonb) AS parents OFFSET 0) p
        CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END AS parent) edge
      ) next
      WHERE c.depth < 128 AND cardinality(c.pending) > 0
    ), visible AS MATERIALIZED (
      SELECT node, jsonb_array_length(parents) = 0 AS terminal,
        CASE WHEN jsonb_array_length(parents) = 1 THEN parents->>0 END AS parent
      FROM coverage c CROSS JOIN LATERAL jsonb_each(c.edges) e(node, parents)
      WHERE ${data}.map_get($1::bigint, '["barrier",' || to_json(node)::text || ']') IS NULL
        AND ${data}.map_get($1::bigint, '["disposed",' || to_json(node)::text || ']') IS NULL
    ), available(node, depth) AS (
      SELECT node, 1 FROM visible WHERE terminal
      UNION ALL
      SELECT child.node, a.depth + 1 FROM available a JOIN visible child ON child.parent = a.node
      WHERE a.depth < 128
    )
    SELECT id AS chain FROM seeds JOIN available ON node = id`,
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
